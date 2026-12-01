// SaveKit for Facebook (content script, isolated world).
//
// fdownloader's "private video" page works by having you open the video's page source,
// copy all of it and paste it into their form; their server then pulls the video links
// (browser_native_hd_url / browser_native_sd_url) out of the JSON in that HTML.
// We already run inside facebook.com with your login, so we skip the copy-paste:
//  1. fb-hook.js (Facebook's own JS world) indexes the media data Facebook loads: the JSON
//     blocks in the page HTML and its GraphQL responses.
//  2. A download button goes next to Share on posts, reels, videos and photos.
//  3. On click we work out what the post holds: photos from their /photo/?fbid=… links;
//     videos from the player's React data, its length, the files it's been playing, or
//     the post's own link (Facebook only fills that in on hover, so we hover it).
//  4. Anything the index doesn't have: fetch that video/photo/post page's HTML (the same
//     "page source" fdownloader asks for), index it and look again.
//  5. The background worker saves the CDN file with chrome.downloads.
// Alt+click the button: copies a debug report (what the extension sees on this post).
(() => {
  'use strict';
  const T = globalThis.SaveKit;
  if (!T) return;
  const { el, toast, isCountLabel, createButton, downloadMedia, downloadAll, openMenu } = T;

  // aria-labels (English UI), on the button or on its icon.
  const SHARE_RE = /^(share\b|send this to friends|send$)/i; // not "Shared with Public"
  const COMMENT_RE = /^(leave a comment|comment)(,|$)/i; // not "Comment by …", "Write a comment…"
  const LIKE_RE = /like|react/i; // "Like", "Remove Like", "Change Love reaction", "Like: 161 people"
  // Long, specific label: safe to use even when we can't find the rest of the action row.
  const SURE_SHARE = /^send this to friends or post it on your (profile|timeline)\.$/i;
  const SKIP_PATHS = /^\/(messages|stories)\//;
  const MAIN_BTN = '.it-dl-btn:not(.it-overlay)';
  const POST_BOUNDARY = '[role="article"], [aria-posinset], [role="dialog"], [role="main"]';
  const NUM_ID = /^\d{5,}$/;
  // Links worth fetching to find a post's video: the post / video page itself.
  const POST_LINK = /\/(?:posts|videos|reels?|watch|permalink\.php|story\.php|share\/[vrp])(?:\/|$)/;
  const PAGE_CACHE_MS = 10 * 60 * 1000;
  const MAX_PAGE_FETCHES = 6;
  const BUTTON_TITLE = 'Download (SaveKit) · Shift+click: pick · Alt+click: debug report';

  // ---------------------------------------------------------------- helpers

  const numId = (v) => (v != null && NUM_ID.test(String(v)) ? String(v) : null);
  const labelOf = (n) => (n.getAttribute('aria-label') || '').trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isBig(node, min) {
    const r = node.getBoundingClientRect();
    return r.width >= min && r.height >= min;
  }

  function fbUrl(href) {
    try {
      const u = new URL(href, location.href);
      return /(^|\.)facebook\.com$/.test(u.hostname) ? u : null;
    } catch {
      return null;
    }
  }

  // /photo/?fbid=1449405377372843&set=a.401…, /photo.php?fbid=…, /<page>/photos/a.401…/1449…/
  function photoIdFromHref(href) {
    const u = fbUrl(href);
    if (!u) return null;
    if (/^\/photo(?:\.php)?\/?$/.test(u.pathname)) return numId(u.searchParams.get('fbid'));
    const m = u.pathname.match(/\/photos\/(?:[a-z]+\.[\d.]+\/)?(\d{5,})\/?$/);
    return m ? m[1] : null;
  }

  // /reel/<id>, /<page>/videos/<id>/, /watch/?v=<id>, /video.php?v=<id>
  function videoIdFromHref(href) {
    const u = fbUrl(href);
    if (!u) return null;
    const m = u.pathname.match(/^\/reels?\/(\d{5,})/) || u.pathname.match(/\/videos\/(?:[^/]+\/)?(\d{5,})\/?$/);
    if (m) return m[1];
    if (/^\/(?:watch(?:\/live)?\/?|video\.php)$/.test(u.pathname)) return numId(u.searchParams.get('v'));
    return null;
  }

  // The photo/video this tab's URL is showing, if any.
  function mediaRoute() {
    const photo = photoIdFromHref(location.href);
    if (photo) return { type: 'photo', id: photo };
    const video = videoIdFromHref(location.href);
    return video ? { type: 'video', id: video } : null;
  }

  const inPost = (node) => !!node.closest('[role="feed"], [role="article"], [aria-posinset]');

  // Inside `container` but not inside one of its comments (nested role="article").
  function outsideComments(node, container) {
    const article = node.closest('[role="article"]');
    return !(article && article !== container && container.contains(article));
  }

  // Unicode-friendly (page names are often not ASCII), safe for a file name.
  function fileBase(owner, id) {
    const who = String(owner || '')
      .normalize('NFC')
      .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '_') // \p{M}: vowel signs in Hindi etc.
      .replace(/^[._]+|[._]+$/g, '')
      .slice(0, 60);
    return `${who || 'facebook'}_${id || Date.now()}`;
  }

  // ---------------------------------------------------------------- talking to fb-hook.js

  // dispatchEvent runs listeners synchronously (across worlds too), so the answer is in
  // before it returns. null means the hook isn't there (tab open from before an extension reload).
  let queryId = 0;
  function askPage(query) {
    const id = `${Date.now()}-${++queryId}`;
    let answer = null;
    const onAnswer = (e) => {
      try {
        const data = JSON.parse(e.detail);
        if (data?.id === id) answer = data;
      } catch {}
    };
    document.addEventListener('savekit-fb:answer', onAnswer);
    try {
      document.dispatchEvent(new CustomEvent('savekit-fb:query', { detail: JSON.stringify({ id, ...query }) }));
    } finally {
      document.removeEventListener('savekit-fb:answer', onAnswer);
    }
    return answer;
  }

  // Tag elements so the page-world hook can find them, ask, untag.
  let tagSeq = 0;
  function askAbout(nodes, field, extra = {}) {
    const tokens = nodes.map((n) => {
      const t = `it${Date.now()}_${++tagSeq}`;
      n.setAttribute('data-it-fb', t);
      return t;
    });
    try {
      return { tokens, answer: askPage({ ...extra, [field]: tokens }) };
    } finally {
      for (const n of nodes) n.removeAttribute('data-it-fb');
    }
  }

  // Fetch a page's HTML with your login (what fdownloader has you copy by hand) and index
  // it. Resolves to the media ids found in it, in page order.
  const fetchedPages = new Map();
  function indexPage(path) {
    const hit = fetchedPages.get(path);
    if (hit && Date.now() - hit.at < PAGE_CACHE_MS) return hit.promise;
    const promise = (async () => {
      const res = await fetch(location.origin + path, {
        credentials: 'include',
        headers: { Accept: 'text/html,application/xhtml+xml' },
      });
      if (!res.ok) throw new Error(`Facebook returned ${res.status}`);
      const answer = askPage({ html: await res.text() });
      if (!answer) throw new Error('page hook missing');
      return answer.found || { videos: [], photos: [] };
    })();
    promise.catch(() => {
      if (fetchedPages.get(path)?.promise === promise) fetchedPages.delete(path);
    });
    fetchedPages.set(path, { at: Date.now(), promise });
    return promise;
  }

  // Path + query without Facebook's tracking params (__cft__, __tn__, …).
  function cleanPath(u) {
    const q = new URLSearchParams(u.search);
    for (const k of [...q.keys()]) if (k.startsWith('__')) q.delete(k);
    const s = q.toString();
    return u.pathname + (s ? `?${s}` : '');
  }

  function pagesFor(ref) {
    const route = mediaRoute();
    const paths = [];
    if (route && route.type === ref.type && route.id === ref.id) paths.push(location.pathname + location.search);
    if (ref.type === 'photo') paths.push(`/photo/?fbid=${ref.id}`);
    else paths.push(`/watch/?v=${ref.id}`, `/reel/${ref.id}/`);
    return [...new Set(paths)];
  }

  // ---------------------------------------------------------------- what does this post hold?

  // From our button, climb to the post: stop before an ancestor that holds another
  // post's button, or at an obvious post/dialog/page boundary.
  function postContainer(btn) {
    let node = btn;
    for (let i = 0; i < 40; i++) {
      const parent = node.parentElement;
      if (!parent || parent === document.body || parent.matches('[role="feed"]')) break;
      if (parent.querySelectorAll(MAIN_BTN).length > 1) break;
      node = parent;
      if (node.matches(POST_BOUNDARY)) break;
    }
    return node;
  }

  // The post around an element, by structure only (for posts that have no button of ours).
  function postOf(node) {
    let n = node;
    for (let i = 0; i < 30; i++) {
      const parent = n.parentElement;
      if (!parent || parent === document.body || parent.matches('[role="feed"]')) break;
      n = parent;
      if (n.matches(POST_BOUNDARY)) break;
    }
    return n;
  }

  // Videos and photos in DOM order. Skips comments.
  function domRefs(container) {
    const refs = [];
    const seen = new Set();
    for (const node of container.querySelectorAll('video, a[href]')) {
      if (!outsideComments(node, container)) continue;
      if (node.tagName === 'VIDEO') {
        if (isBig(node, 120)) refs.push({ type: 'video', el: node });
        continue;
      }
      const id = photoIdFromHref(node.getAttribute('href'));
      if (!id || seen.has(id)) continue;
      const img = [...node.querySelectorAll('img')].find((i) => isBig(i, 80));
      if (!img) continue;
      seen.add(id);
      refs.push({ type: 'photo', id, img });
    }
    if (!refs.length) {
      // No player mounted yet: a link to the video will do.
      for (const a of container.querySelectorAll('a[href]')) {
        const id = outsideComments(a, container) && videoIdFromHref(a.getAttribute('href'));
        if (id) {
          refs.push({ type: 'video', id });
          break;
        }
      }
    }
    return refs;
  }

  function mediaRefsFor(btn) {
    const route = mediaRoute();
    const target = overlayTarget.get(btn);
    if (target) {
      if (target.tagName === 'VIDEO') {
        const fallbackId = route?.type === 'video' && !inPost(target) ? route.id : null;
        return { refs: [{ type: 'video', el: target, fallbackId }], container: postOf(target) };
      }
      return { refs: route?.type === 'photo' ? [{ type: 'photo', id: route.id, img: target }] : [], container: null };
    }
    const container = postContainer(btn);
    const refs = domRefs(container);
    if (!refs.length && route) return { refs: [{ ...route }], container };
    // The photo/video viewer's own action bar (not a post in a feed): the URL names the media.
    const videoRefs = refs.filter((r) => r.type === 'video');
    if (route?.type === 'video' && !inPost(container) && videoRefs.length === 1) videoRefs[0].fallbackId = route.id;
    return { refs, container };
  }

  // ---------------------------------------------------------------- naming the video

  function mergeAnswer(into, ans) {
    if (!ans) return;
    Object.assign(into.videos, ans.videos);
    Object.assign(into.photos, ans.photos);
    Object.assign(into.groups, ans.groups);
  }

  const playable = (v) => !!(v && (v.hd || v.sd || v.dash));

  // Who the post is by / where it was posted: header link texts ("Rishu Mishra",
  // "FRB Trolls") and the numeric ids in their links (/groups/958…/user/615…/).
  function postHints(container) {
    const names = new Set();
    const ids = new Set();
    if (!container) return { names, ids };
    for (const n of container.querySelectorAll('a, svg[aria-label]')) {
      if (!outsideComments(n, container)) continue;
      const name = (n.tagName === 'A' ? n.textContent : n.getAttribute('aria-label') || '').trim().toLowerCase();
      if (name && name.length <= 80) names.add(name);
      const u = n.tagName === 'A' && fbUrl(n.getAttribute('href'));
      if (!u) continue;
      for (const m of u.pathname.matchAll(/\/(\d{5,})(?=\/|$)/g)) ids.add(m[1]);
      const id = numId(u.searchParams.get('id'));
      if (id) ids.add(id);
    }
    return { names, ids };
  }

  const ownedBy = (v, hints) =>
    !!v && !!hints && ((v.owner && hints.names.has(v.owner.trim().toLowerCase())) || (v.ownerId && hints.ids.has(v.ownerId)));

  // The hook couldn't read the id off the player: use the same-length videos it has
  // indexed and the video files the player has been fetching lately.
  function pickCandidate(p, ans, hints) {
    const same = p.durationMatches || [];
    const recent = p.recent || [];
    const both = recent.find((id) => same.includes(id));
    if (both) return both;
    if (same.length === 1) return same[0];
    if (same.length > 1) {
      // Several videos of about this length: the one by this post's author…
      const owned = same.filter((id) => ownedBy(ans?.videos[id], hints));
      if (owned.length === 1) return owned[0];
      // …or the one whose length matches to the millisecond (rough copies are whole seconds).
      const pool = owned.length ? owned : same;
      const gaps = pool
        .map((id) => [id, Math.abs((ans?.videos[id]?.duration ?? Infinity) - p.duration)])
        .sort((a, b) => a[1] - b[1]);
      if (gaps[0][1] < 0.05 && (gaps.length === 1 || gaps[1][1] > 0.25)) return gaps[0][0];
      return null;
    }
    return (p.playing && recent[0]) || null;
  }

  // From a fetched post page: its video (same length as the one on screen when we know both).
  function pickFound(ids, ans, duration) {
    const ok = ids.filter((id) => playable(ans.videos[id]));
    if (duration && ok.some((id) => ans.videos[id].duration)) {
      return ok.find((id) => Math.abs((ans.videos[id].duration || 0) - duration) <= 1) || null;
    }
    return ok[0] || null;
  }

  function probeRefs(refs, ans, hints) {
    const unnamed = refs.filter((r) => r.el && !r.id);
    const { tokens, answer } = askAbout(
      unnamed.map((r) => r.el),
      'tokens',
      {
        videoIds: refs.filter((r) => r.type === 'video' && r.id).map((r) => r.id),
        photoIds: refs.filter((r) => r.type === 'photo' && r.id).map((r) => r.id),
      }
    );
    if (!answer) throw new Error("SaveKit isn't running in this tab yet. Refresh the page and try again.");
    mergeAnswer(ans, answer);
    unnamed.forEach((r, i) => {
      const p = answer.probes[tokens[i]];
      if (!p) return;
      r.probe = p;
      r.hd = p.hd;
      r.sd = p.sd;
      r.id = p.id || pickCandidate(p, ans, hints);
    });
  }

  function hover(a, on) {
    const init = { bubbles: true, cancelable: true, view: window, relatedTarget: on ? document.body : null };
    a.dispatchEvent(new MouseEvent(on ? 'mouseover' : 'mouseout', init));
    a.dispatchEvent(new MouseEvent(on ? 'mouseenter' : 'mouseleave', { ...init, bubbles: false }));
    a.dispatchEvent(new FocusEvent(on ? 'focusin' : 'focusout', { bubbles: true }));
  }

  // The post's links. Facebook leaves the timestamp link as href="#" or as a bare
  // "https://www.facebook.com/?__cft__…" until you hover it, so read the link's React
  // props, and hover it for a moment.
  function isPlaceholderLink(a) {
    const h = a.getAttribute('href') || '#';
    if (h.startsWith('#')) return true;
    const u = fbUrl(h);
    return !!u && u.pathname === '/';
  }

  async function postLinks(container) {
    const anchors = [...container.querySelectorAll('a')].filter((a) => outsideComments(a, container));
    const hidden = anchors.filter(isPlaceholderLink).slice(0, 10);
    const { tokens, answer } = askAbout(hidden, 'linkTokens');
    const fromProps = tokens.flatMap((t) => answer?.links?.[t] || []);
    if (hidden.length) {
      hidden.forEach((a) => hover(a, true));
      await sleep(250);
    }
    const hrefs = anchors.filter((a) => !isPlaceholderLink(a)).map((a) => a.getAttribute('href'));
    hidden.forEach((a) => hover(a, false));
    return [...new Set([...fromProps, ...hrefs])];
  }

  // Last resort for a post's video: its own link → video id, or the post page's source.
  async function nameFromPost(refs, container, ans) {
    const unnamed = refs.filter((r) => r.type === 'video' && !r.id);
    if (unnamed.length > 1 || (!unnamed.length && refs.length)) return;
    // The links belong to the whole post, so only use them when it has one video.
    if ([...container.querySelectorAll('video')].filter((v) => isBig(v, 120)).length > 1) return;
    const target = unnamed[0] || null;
    const name = (id) => (target ? (target.id = id) : refs.push({ type: 'video', id }));

    const hrefs = await postLinks(container);
    const direct = hrefs.map(videoIdFromHref).find(Boolean);
    if (direct) return name(direct);

    const post = hrefs.map(fbUrl).find((u) => u && POST_LINK.test(u.pathname));
    if (!post) return;
    let found;
    try {
      found = await indexPage(cleanPath(post));
    } catch {
      return;
    }
    mergeAnswer(ans, askPage({ videoIds: found.videos }));
    const id = pickFound(found.videos, ans, target?.probe?.duration);
    if (id) name(id);
  }

  // ---------------------------------------------------------------- refs → downloadable files

  function buildItem(ref, ans) {
    if (ref.type === 'video') {
      const v = ans.videos[ref.id] || {};
      const base = fileBase(v.owner, ref.id);
      const thumb = v.thumb || ref.el?.getAttribute('poster') || '';
      const url = v.hd || ref.hd || v.sd || ref.sd;
      if (url) return { type: 'video', url, thumb, name: base };
      if (v.dash?.video) {
        const parts = [{ type: 'video', url: v.dash.video, name: `${base}_video` }];
        if (v.dash.audio) parts.push({ type: 'audio', url: v.dash.audio, name: `${base}_audio` });
        return { type: 'video', url: v.dash.video, thumb, name: base, parts };
      }
      const src = ref.el?.currentSrc || '';
      if (/^https:\/\/[^/]+\.fbcdn\.net\//.test(src)) return { type: 'video', url: src, thumb, name: base };
      return null;
    }
    const p = ans.photos[ref.id];
    const domSrc = ref.img?.currentSrc || ref.img?.src || '';
    const domWidth = ref.img?.naturalWidth || 0;
    let url = p?.uri;
    if (!url || (domSrc && p.width && domWidth > p.width)) url = /^https:\/\/[^/]+\.fbcdn\.net\//.test(domSrc) ? domSrc : url;
    if (!url) return null;
    return { type: 'image', url, thumb: domSrc || url, name: fileBase(p?.owner, ref.id) };
  }

  function needsPage(ref, ans, single) {
    if (!ref.id) return false;
    if (ref.type === 'video') return !(playable(ans.videos[ref.id]) || ref.hd || ref.sd);
    const p = ans.photos[ref.id];
    // A lone photo we only have in a small size: the photo page has the full one.
    return !p || (single && p.width > 0 && Math.max(p.width, p.height) < 1000);
  }

  async function resolve(refs, container = null) {
    const ans = { videos: {}, photos: {}, groups: {} };
    // 1. Which video is each player? (React data, length, recent files.) What does the index have?
    probeRefs(refs, ans, postHints(container));
    // 2. Still unknown: the post's own link (hovered into existence) or its page source.
    if (container && (!refs.length || refs.some((r) => r.type === 'video' && !r.id))) await nameFromPost(refs, container, ans);
    for (const r of refs) r.id ||= r.fallbackId || null;

    // Multi-photo posts only show 4–5 tiles; Facebook's data lists them all.
    const list = [];
    const seen = new Set();
    const push = (r) => {
      const key = r.id ? `${r.type}:${r.id}` : null;
      if (key && seen.has(key)) return;
      if (key) seen.add(key);
      list.push(r);
    };
    for (const r of refs) {
      const group = r.id && ans.groups[r.id];
      if (!group) {
        push(r);
        continue;
      }
      for (const m of group) push(refs.find((x) => x.id === m.id && x.type === m.type) || { type: m.type, id: m.id });
    }

    // 3. Not in the index (or only small): read that photo/video page's HTML.
    let fetches = 0;
    const single = list.length === 1;
    for (const r of list) {
      if (!needsPage(r, ans, single)) continue;
      for (const path of pagesFor(r)) {
        if (fetches >= MAX_PAGE_FETCHES) break;
        fetches++;
        try {
          await indexPage(path);
        } catch {
          continue;
        }
        mergeAnswer(ans, askPage(r.type === 'video' ? { videoIds: [r.id] } : { photoIds: [r.id] }));
        if (!needsPage(r, ans, false)) break;
      }
    }

    const media = list.map((r) => buildItem(r, ans)).filter(Boolean);
    if (!media.length) {
      const hint = ' Alt+click the download button to copy a debug report.';
      if (!list.length) throw new Error("Couldn't find a photo or video in this post." + hint);
      throw new Error(
        list.some((r) => r.type === 'video')
          ? "Couldn't get this video's download link." + hint
          : "Couldn't get this photo's download link." + hint
      );
    }
    return { media };
  }

  // ---------------------------------------------------------------- clicking

  async function deliver(set, anchor, pick) {
    const n = set.media.length;
    if (n === 1 && !pick) {
      const m = set.media[0];
      await downloadMedia(m);
      toast(
        m.parts?.length > 1
          ? 'Saving video and audio as two files (Facebook has no combined file for this one)…'
          : `Downloading ${m.type === 'video' ? 'video' : 'photo'}…`
      );
      return;
    }
    openMenu(anchor, set, { label: `${n} item${n === 1 ? '' : 's'} · tap to save` });
  }

  async function onButtonClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const btn = e.currentTarget;
    if (e.altKey) return copyDebugReport(btn);
    if (btn.classList.contains('it-busy')) return;
    btn.classList.add('it-busy');
    try {
      const { refs, container } = mediaRefsFor(btn);
      await deliver(await resolve(refs, container), btn, e.shiftKey);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.classList.remove('it-busy');
    }
  }

  // ---------------------------------------------------------------- debug report (Alt+click)

  function describe(n) {
    const r = n.getBoundingClientRect();
    const role = n.getAttribute('role');
    const label = n.getAttribute('aria-label');
    const text = label ? '' : ` "${n.textContent.trim().slice(0, 30)}"`;
    return `${n.tagName.toLowerCase()}${role ? `[${role}]` : ''}${label ? ` "${label.slice(0, 70)}"` : text} @${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`;
  }

  async function copyDebugReport(btn) {
    const target = overlayTarget.get(btn);
    const container = target ? postOf(target) : postContainer(btn);
    const video = target?.tagName === 'VIDEO' ? target : [...container.querySelectorAll('video')].find((v) => isBig(v, 120));
    let debug = null;
    if (video) {
      const token = `itdbg${Date.now()}`;
      video.setAttribute('data-it-fb', token);
      try {
        debug = askPage({ debug: token })?.debug;
      } finally {
        video.removeAttribute('data-it-fb');
      }
    }
    if (!debug) debug = askPage({ debug: true })?.debug || 'no answer from fb-hook.js (refresh the page)';
    const inside = (n) => outsideComments(n, container);
    const report = {
      savekit: chrome.runtime.getManifest?.().version,
      page: location.href.slice(0, 200),
      route: mediaRoute(),
      lang: document.documentElement.lang,
      button: target ? 'on the video/photo (fallback)' : 'next to Share',
      container: describe(container),
      labelled: [...container.querySelectorAll('[aria-label]')].filter(inside).slice(0, 80).map(describe),
      unlabelledButtons: [...container.querySelectorAll('[role="button"]:not([aria-label])')]
        .filter((n) => inside(n) && n.getBoundingClientRect().width > 0)
        .slice(0, 30)
        .map(describe),
      links: [...container.querySelectorAll('a')].filter(inside).slice(0, 30).map((a) => `${(a.getAttribute('href') || '(no href)').slice(0, 140)} ${describe(a)}`),
      video: video ? { duration: video.duration, paused: video.paused, src: (video.currentSrc || '').slice(0, 40) } : null,
      hook: debug,
    };
    const text = JSON.stringify(report, null, 1);
    try {
      await navigator.clipboard.writeText(text);
      toast('Debug report copied. Paste it in the chat.');
    } catch {
      showText(text);
    }
  }

  // Clipboard blocked: show the report in a box to copy by hand.
  function showText(text) {
    document.querySelector('.it-debug')?.remove();
    const box = el('div', 'it-debug');
    const area = el('textarea');
    area.value = text;
    area.readOnly = true;
    const close = el('button', 'it-all', 'Close');
    close.type = 'button';
    close.addEventListener('click', () => box.remove());
    box.append(el('div', 'it-title', 'Copy this debug report (Ctrl+A, Ctrl+C) and paste it in the chat'), area, close);
    document.body.append(box);
    area.focus();
    area.select();
  }

  // ---------------------------------------------------------------- button next to Share

  // From an action button, climb to the row that also holds the Like button.
  function findRow(actionBtn) {
    let slot = actionBtn;
    let row = actionBtn.parentElement;
    for (let i = 0; row && i < 7; i++) {
      if (row.querySelectorAll('[role="button"], button').length > 14) return null; // gone past the action bar
      for (const n of row.querySelectorAll('[aria-label]')) {
        if (n === actionBtn || actionBtn.contains(n) || n.contains(actionBtn)) continue;
        if (LIKE_RE.test(labelOf(n))) return { row, slot, like: n };
      }
      slot = row;
      row = row.parentElement;
    }
    return null;
  }

  function childOf(row, node) {
    let n = node;
    while (n && n.parentElement !== row) n = n.parentElement;
    return n;
  }

  // Is `a` above/below `b` (a vertical action column, like the reel viewer's)?
  function isStacked(a, b) {
    const r1 = a.getBoundingClientRect();
    const r2 = b.getBoundingClientRect();
    if (!r1.width || !r2.width) return false;
    return Math.abs(r1.top - r2.top) > Math.min(r1.height, r2.height) / 2 && Math.abs(r1.left - r2.left) < Math.max(r1.width, r2.width) / 2;
  }

  // Facebook paints its action icons the same colour as the counts beside them ("113",
  // "33"). The Share icon element itself can report a dimmer colour, so read a count.
  function iconColor(actionBtn, row) {
    for (const n of (row || actionBtn).querySelectorAll('span, div')) {
      if (n.childElementCount || n.closest('.it-dl-btn')) continue;
      if (/^\d[\d.,]*\s*[KkMm]?$/.test(n.textContent.trim())) return getComputedStyle(n).color;
    }
    for (const n of (row || actionBtn).querySelectorAll('span')) {
      if (!n.childElementCount && n.textContent.trim() && !n.closest('.it-dl-btn')) return getComputedStyle(n).color;
    }
    return getComputedStyle(actionBtn).color;
  }

  function makeButton(actionBtn, row) {
    const icon = actionBtn.querySelector('svg, i, img');
    const w = Math.round(icon?.getBoundingClientRect().width || 0);
    return createButton({
      size: w >= 12 && w <= 40 ? w : 20,
      color: iconColor(actionBtn, row),
      strokeWidth: 2.2,
      title: BUTTON_TITLE,
      onClick: onButtonClick,
    });
  }

  function injectAfter(actionBtn, { requireRow, unlessShare }) {
    const found = findRow(actionBtn);
    if (!found && requireRow) return;
    const row = found ? found.row : actionBtn.parentElement;
    const slot = found ? found.slot : actionBtn;
    if (!row || row.querySelector('.it-dl-btn')) return;
    if (unlessShare) {
      // Only when the post really has no Share (its Share may sit in a separate group).
      const post = postOf(row);
      if (post.querySelector(MAIN_BTN)) return;
      if ([...post.querySelectorAll('[aria-label]')].some((b) => SHARE_RE.test(labelOf(b)))) return;
    }
    const btn = makeButton(actionBtn, found?.row);
    // Vertical column (reel viewer): at the top, above Like.
    const likeSlot = found && childOf(row, found.like);
    if (likeSlot && likeSlot !== slot && isStacked(slot, likeSlot)) {
      likeSlot.before(btn);
      return;
    }
    // Horizontal bar: right after Share, hopping over its count ([share icon][23]).
    let anchor = slot;
    while (isCountLabel(anchor.nextElementSibling)) anchor = anchor.nextElementSibling;
    anchor.after(btn);
  }

  // ---------------------------------------------------------------- fallback: button on the media

  // If the action bar couldn't be found (another UI language, new markup), put a small
  // button on the video itself, and on the photo in the photo viewer.
  const overlayTarget = new WeakMap(); // overlay button → <video>/<img>
  const overlayOf = new WeakMap(); // <video>/<img> → overlay button

  function isCovered(media) {
    for (let n = media.parentElement, i = 0; n && n !== document.body && i < 40; n = n.parentElement, i++) {
      const count = n.querySelectorAll(MAIN_BTN).length;
      if (count) return count === 1;
    }
    return false;
  }

  // The largest ancestor that is still just the player (same size as the media).
  function overlayHost(media) {
    const mr = media.getBoundingClientRect();
    let host = media.parentElement;
    for (let n = host, i = 0; n && n !== document.body && i < 8; n = n.parentElement, i++) {
      const r = n.getBoundingClientRect();
      if (r.width > mr.width * 1.15 + 4 || r.height > mr.height * 1.15 + 4) break;
      host = n;
    }
    return host;
  }

  function addOverlay(media) {
    const host = overlayHost(media);
    if (!host) return;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    const btn = createButton({ size: 18, color: '#fff', title: BUTTON_TITLE, onClick: onButtonClick });
    btn.classList.add('it-overlay');
    overlayTarget.set(btn, media);
    overlayOf.set(media, btn);
    host.append(btn);
  }

  function mainPhoto() {
    let best = null;
    let bestArea = 0;
    for (const img of document.querySelectorAll('img')) {
      if (!/\.fbcdn\.net\//.test(img.currentSrc || img.src)) continue;
      const r = img.getBoundingClientRect();
      const area = r.width * r.height;
      if (r.width >= 300 && r.height >= 300 && area > bestArea) {
        best = img;
        bestArea = area;
      }
    }
    return best;
  }

  function scanOverlays() {
    const targets = [...document.querySelectorAll('video')].filter((v) => isBig(v, 200));
    if (mediaRoute()?.type === 'photo' && !document.querySelector(MAIN_BTN)) {
      const img = mainPhoto();
      if (img) targets.push(img);
    }
    for (const media of targets) {
      const existing = overlayOf.get(media);
      if (media.tagName === 'VIDEO' && isCovered(media)) {
        existing?.remove();
        overlayOf.delete(media);
        continue;
      }
      if (!existing?.isConnected) addOverlay(media);
    }
    // Photo viewer whose action bar showed up later: drop the stand-in.
    if (document.querySelector(MAIN_BTN)) {
      for (const b of document.querySelectorAll('.it-overlay')) {
        if (overlayTarget.get(b)?.tagName === 'IMG') b.remove();
      }
    }
  }

  // ---------------------------------------------------------------- scanning

  function scan() {
    if (SKIP_PATHS.test(location.pathname)) return;
    const shares = new Map(); // button → is the label the long, specific one?
    const comments = new Set();
    for (const n of document.querySelectorAll('[aria-label]')) {
      const label = labelOf(n);
      if (!label || label.length > 60) continue;
      const isShare = SHARE_RE.test(label);
      if (!isShare && !COMMENT_RE.test(label)) continue;
      if (n.closest('.it-dl-btn, .it-menu, .it-debug, [role="navigation"], [role="banner"]')) continue;
      const button = n.closest('[role="button"], button') || n;
      if (isShare) shares.set(button, shares.get(button) || SURE_SHARE.test(label));
      else comments.add(button);
    }
    for (const [b, sure] of shares) {
      try {
        injectAfter(b, { requireRow: !sure });
      } catch (err) {
        console.debug('[SaveKit] inject failed', err);
      }
    }
    // Posts without a Share button (e.g. friends-only): go after Comment instead.
    for (const b of comments) {
      try {
        injectAfter(b, { requireRow: true, unlessShare: true });
      } catch (err) {
        console.debug('[SaveKit] inject failed', err);
      }
    }
    try {
      scanOverlays();
    } catch (err) {
      console.debug('[SaveKit] overlay failed', err);
    }
  }

  let scanQueued = false;
  new MutationObserver(() => {
    if (scanQueued) return;
    scanQueued = true;
    setTimeout(() => {
      scanQueued = false;
      scan();
    }, 400);
  }).observe(document.documentElement, { childList: true, subtree: true });
  scan();

  // ---------------------------------------------------------------- toolbar-icon fallback

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'it-download-current') return;
    (async () => {
      const route = mediaRoute();
      if (!route) throw new Error('Open a Facebook photo, video or reel first, or use the download button on a post.');
      const set = await resolve([{ ...route }]);
      await downloadAll(set);
      toast(`Downloading ${set.media.length} file${set.media.length > 1 ? 's' : ''}…`);
    })().catch((err) => toast(err.message, true));
  });
})();
