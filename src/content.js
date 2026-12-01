// SaveKit content script.
//
// How it works:
//  1. Watches the Instagram page and drops a download button right after every
//     post/reel/story "Share" (paper-plane) button.
//  2. Posts & reels: the shortcode in the URL ("Df_6S6wNZOI" in /p/Df_6S6wNZOI/) is
//     the numeric media id in base64, so we decode it and call /api/v1/media/<id>/info/.
//  3. Stories & highlights: look up the user id, fetch the whole story reel via
//     /api/v1/feed/reels_media/, then work out which story is on screen.
//  4. All calls are the same ones instagram.com makes, sent with your own login
//     cookies. The full-resolution CDN URLs go to the background worker, which saves
//     them with chrome.downloads. No third-party server is involved.
(() => {
  'use strict';

  // Button, toast, picker and download helpers live in common.js.
  const { toast, safeName, isCountLabel, createButton, downloadMedia, downloadAll, openMenu } = globalThis.SaveKit;

  // Public web-app id that instagram.com sends with every API request.
  const IG_APP_ID = '936619743392459';
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  // Matches /p/CODE, /reel/CODE, /reels/CODE, /tv/CODE and /username/p/CODE.
  const POST_RE = /\/(?:p|reels?|tv)\/(?!audio\/)([A-Za-z0-9_-]{5,})/;
  // /stories/<username>/[<storyPk>/]  or  /stories/highlights/<highlightId>/
  const STORY_RE = /^\/stories\/([^/?#]+)(?:\/(\d+))?/;
  const SHARE_SELECTOR = 'svg[aria-label="Share"], svg[aria-label="Share Post"]';
  const SEND_SELECTOR = 'svg[aria-label="Direct"], svg[aria-label="Send"]';
  // Language-independent fallback: the paper-plane icon's polygon.
  const PLANE_SELECTOR = 'svg polygon[points^="11.698 20.334"]';
  // Posts from private accounts have no Share button; we sit after Comment instead.
  const COMMENT_SELECTOR = 'svg[aria-label="Comment"], svg path[d^="M20.656 17.008"]';
  const SKIP_PATHS = /^\/(direct|accounts)\//;
  const POST_CACHE_MS = 10 * 60 * 1000; // CDN links are signed and expire; don't cache forever
  const STORY_CACHE_MS = 60 * 1000; // people post new stories; keep this short
  const USER_CACHE_MS = 24 * 60 * 60 * 1000;

  // ---------------------------------------------------------------- helpers

  function shortcodeToMediaId(code) {
    // Shortcodes are the media id written in base64 (URL alphabet). Longer
    // private-post codes start with the same 11 characters.
    let id = 0n;
    for (const ch of code.slice(0, 11)) {
      const v = B64.indexOf(ch);
      if (v < 0) throw new Error(`Bad shortcode: ${code}`);
      id = id * 64n + BigInt(v);
    }
    return id.toString();
  }

  function storyRoute() {
    const m = location.pathname.match(STORY_RE);
    if (!m) return null;
    if (m[1] === 'highlights') {
      return m[2] ? { kind: 'highlight', key: `highlight:${m[2]}`, reelId: `highlight:${m[2]}`, pk: null } : null;
    }
    const username = decodeURIComponent(m[1]);
    return { kind: 'story', key: `story:${username}`, username, pk: m[2] || null };
  }

  function cookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  function wwwClaim() {
    try {
      return sessionStorage.getItem('www-claim-v2') || '0';
    } catch {
      return '0';
    }
  }

  // "https://scontent…/v/t51…/476353001_1234_5678_n.jpg?stp=…" → "476353001_1234_5678_n.jpg".
  // The same file name is used for every resolution of an asset, so it identifies the media.
  function assetName(u) {
    try {
      const url = new URL(u, location.href);
      if (!/(^|\.)(cdninstagram\.com|fbcdn\.net)$/.test(url.hostname)) return null;
      return url.pathname.split('/').pop() || null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- Instagram API

  async function apiGet(path) {
    const res = await fetch(location.origin + path, {
      credentials: 'include',
      headers: {
        Accept: '*/*',
        'X-IG-App-ID': IG_APP_ID,
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRFToken': cookie('csrftoken'),
        'X-IG-WWW-Claim': wwwClaim(),
      },
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error("Instagram refused the request. Make sure you're logged in.");
    }
    if (res.status === 429) throw new Error('Instagram is rate-limiting you. Wait a minute and try again.');
    if (!res.ok) throw new Error(`Instagram API error ${res.status}`);
    if (!(res.headers.get('content-type') || '').includes('json')) {
      throw new Error("Instagram didn't return data. Are you logged in?");
    }
    return res.json();
  }

  const cache = new Map();
  function cached(key, ttl, load) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.promise;
    const promise = load();
    promise.catch(() => {
      if (cache.get(key)?.promise === promise) cache.delete(key);
    });
    cache.set(key, { at: Date.now(), promise });
    return promise;
  }

  function bestBySize(list) {
    if (!list?.length) return null;
    return list.reduce((a, b) => ((b.width || 0) * (b.height || 0) > (a.width || 0) * (a.height || 0) ? b : a));
  }

  function thumbOf(candidates) {
    if (!candidates?.length) return '';
    const sorted = [...candidates].sort((a, b) => (a.width || 0) - (b.width || 0));
    return (sorted.find((c) => (c.width || 0) >= 150) || sorted[sorted.length - 1]).url;
  }

  // One media node (a post, a carousel child, or a story item) → best video or image.
  function nodeMedia(n) {
    const candidates = n.image_versions2?.candidates;
    const thumb = thumbOf(candidates);
    const video = bestBySize(n.video_versions);
    if (video?.url) return { type: 'video', url: video.url, thumb };
    const image = bestBySize(candidates);
    if (image?.url) return { type: 'image', url: image.url, thumb };
    return null;
  }

  // Current API shape: { items: [ { carousel_media?, video_versions?, image_versions2 } ] }
  function fromApiItem(item) {
    const nodes = item.carousel_media?.length ? item.carousel_media : [item];
    return {
      username: item.user?.username || item.owner?.username || 'instagram',
      media: nodes.map(nodeMedia).filter(Boolean),
    };
  }

  // Older GraphQL shape, still returned by the ?__a=1 fallback some of the time.
  function fromGraphql(m) {
    const nodes = m.edge_sidecar_to_children?.edges?.map((e) => e.node) || [m];
    const media = nodes
      .map((n) => {
        const thumb = n.display_resources?.[0]?.src || n.display_url;
        if (n.is_video && n.video_url) return { type: 'video', url: n.video_url, thumb };
        if (n.display_url) return { type: 'image', url: n.display_url, thumb };
        return null;
      })
      .filter(Boolean);
    return { username: m.owner?.username || 'instagram', media };
  }

  async function fetchPost(code) {
    let post;
    let firstError;
    try {
      const json = await apiGet(`/api/v1/media/${shortcodeToMediaId(code)}/info/`);
      if (json.items?.[0]) post = fromApiItem(json.items[0]);
    } catch (err) {
      firstError = err;
    }
    if (!post) {
      // Fallback: the legacy JSON view of the post page.
      try {
        const json = await apiGet(`/p/${code}/?__a=1&__d=dis`);
        if (json.items?.[0]) post = fromApiItem(json.items[0]);
        else if (json.graphql?.shortcode_media) post = fromGraphql(json.graphql.shortcode_media);
      } catch (err) {
        firstError ||= err;
      }
    }
    if (!post) throw firstError || new Error("Couldn't load this post's media.");
    if (!post.media.length) throw new Error('No downloadable media found in this post.');

    const user = safeName(post.username);
    post.media.forEach((m, i) => {
      m.name = `${user}_${code}${post.media.length > 1 ? `_${i + 1}` : ''}`;
    });
    return post;
  }

  const getPost = (code) => cached(`post:${code}`, POST_CACHE_MS, () => fetchPost(code));

  // ---------------------------------------------------------------- stories & highlights

  // page-hook.js runs in Instagram's own JS world and indexes the story data Instagram
  // loads for its viewer. Ask it over a DOM event. dispatchEvent runs listeners
  // synchronously (across worlds too), so the answer is in before it returns; null means
  // the hook isn't there (e.g. the tab was open before the extension was reloaded).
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
    document.addEventListener('savekit:answer', onAnswer);
    try {
      document.dispatchEvent(new CustomEvent('savekit:query', { detail: JSON.stringify({ id, ...query }) }));
    } finally {
      document.removeEventListener('savekit:answer', onAnswer);
    }
    return answer;
  }

  const knownUserIds = new Map();

  function storyMedia(route, item, ownerName) {
    const m = nodeMedia(item);
    if (!m) return null;
    const u = item.user || item.owner;
    if (u?.username && (u.pk || u.id)) knownUserIds.set(u.username.toLowerCase(), String(u.pk_id || u.pk || u.id));
    // `pk` can be a JSON number too big for JS; the string forms are exact.
    const pk = item.pk_id || (typeof item.pk === 'string' ? item.pk : '') || String(item.id || item.pk || '').split('_')[0];
    const user = safeName(u?.username || ownerName || route.username || 'instagram');
    const assets = [...(item.image_versions2?.candidates || []), ...(item.video_versions || [])]
      .map((c) => assetName(c.url))
      .filter(Boolean);
    return { ...m, pk, takenAt: (item.taken_at || 0) * 1000, assets, name: `${user}_${route.kind}_${pk}` };
  }

  function buildReel(route, items, ownerName) {
    const media = items
      .map((it) => storyMedia(route, it, ownerName))
      .filter(Boolean)
      .sort((a, b) => a.takenAt - b.takenAt);
    return media.length ? { media } : null;
  }

  // 1st choice: what Instagram already loaded for its viewer. No extra requests.
  function pageReel(route) {
    const page = askPage({ key: route.key, username: route.username });
    if (page?.userId && route.username) knownUserIds.set(route.username.toLowerCase(), page.userId);
    return page?.items?.length ? buildReel(route, page.items, page.username) : null;
  }

  // The story named in the URL (/stories/<user>/<pk>/), on its own — same endpoint as posts.
  async function storyByPk(route, pk) {
    const json = await apiGet(`/api/v1/media/${pk}/info/`);
    const m = json.items?.[0] && storyMedia(route, json.items[0]);
    if (!m) throw new Error("Couldn't load this story.");
    return m;
  }

  async function userIdFor(username) {
    const key = username.toLowerCase();
    if (knownUserIds.has(key)) return knownUserIds.get(key);
    return cached(`user:${key}`, USER_CACHE_MS, async () => {
      // Instagram has been retiring this endpoint (404), so it's only a last resort.
      const json = await apiGet(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`);
      const id = json?.data?.user?.id;
      if (!id) throw new Error(`Couldn't look up @${username}.`);
      return String(id);
    });
  }

  // Last resort: the REST reel endpoint.
  function restReel(route) {
    return cached(`reel:${route.key}`, STORY_CACHE_MS, async () => {
      const reelId = route.reelId || (await userIdFor(route.username));
      const json = await apiGet(`/api/v1/feed/reels_media/?reel_ids=${encodeURIComponent(reelId)}`);
      const reel =
        json.reels?.[reelId] ||
        json.reels_media?.find((r) => String(r.id) === String(reelId)) ||
        json.reels_media?.[0];
      const built = reel?.items?.length ? buildReel(route, reel.items, reel.user?.username) : null;
      if (!built) throw new Error('No active stories here (they may have expired).');
      return built;
    });
  }

  // ---------------------------------------------------------------- which story is on screen?

  // The open story's card holds its header (with the "2 h" <time>) and its footer
  // (where our button lives). Side previews of other people's stories sit outside it.
  function storyCard(btn) {
    for (let node = btn?.parentElement, i = 0; node && node !== document.body && i < 20; node = node.parentElement, i++) {
      if (node.querySelector('time[datetime]')) return node;
    }
    return null;
  }

  // Read the screen at click time: the story can auto-advance while the API call runs.
  function snapshotStory(btn) {
    const scope = storyCard(btn) || document;
    const times = [...scope.querySelectorAll('time[datetime]')]
      .map((t) => Date.parse(t.getAttribute('datetime')))
      .filter(Boolean);
    const assets = new Set();
    for (const media of scope.querySelectorAll('video, img')) {
      const r = media.getBoundingClientRect();
      if (r.width < 120 || r.height < 120) continue; // avatars, stickers
      const urls = [
        media.currentSrc,
        media.getAttribute('src'),
        media.getAttribute('poster'),
        ...(media.getAttribute('srcset') || '').split(','),
        ...[...media.querySelectorAll('source')].map((s) => s.getAttribute('src')),
      ];
      for (const u of urls) {
        const a = assetName(String(u || '').trim().split(/\s+/)[0]);
        if (a) assets.add(a);
      }
    }
    return { pk: storyRoute()?.pk || null, times, assets };
  }

  function matchStory(reel, snap) {
    const items = reel.media;
    let i = snap.pk ? items.findIndex((m) => m.pk === snap.pk) : -1;
    if (i < 0) i = items.findIndex((m) => snap.times.some((t) => Math.abs(t - m.takenAt) < 1500));
    if (i < 0) i = items.findIndex((m) => m.assets.some((a) => snap.assets.has(a)));
    return i;
  }

  // ---------------------------------------------------------------- click handling

  function shortcodeFor(btn) {
    // Each feed post / post modal contains a timestamp link (<a href="/p/CODE/"><time>).
    // Walk up from the button and take the first one, but never leave the post.
    for (let node = btn.parentElement; node && node !== document.body; node = node.parentElement) {
      for (const t of node.querySelectorAll('a[href] time')) {
        const m = t.closest('a').getAttribute('href').match(POST_RE);
        if (m) return m[1];
      }
      if (node.matches('article, [role="dialog"], main')) break;
    }
    // Reels tab and direct post pages: the URL is the post.
    return location.pathname.match(POST_RE)?.[1] || null;
  }

  async function handlePost(btn) {
    const code = shortcodeFor(btn);
    if (!code) throw new Error("Couldn't tell which post this is. Open the post and try again.");
    const post = await getPost(code);
    if (post.media.length === 1) {
      await downloadMedia(post.media[0]);
      toast(`Downloading ${post.media[0].type}…`);
    } else {
      openMenu(btn, post, { label: `${post.media.length} items · tap to save` });
    }
  }

  // pickAll: Shift+click, or nothing could be matched → show every story to choose from.
  async function handleStory(btn, pickAll) {
    const route = storyRoute();
    if (!route) throw new Error("Couldn't tell whose story this is.");
    const snap = snapshotStory(btn); // before any await: the story may auto-advance
    const save = async (m) => {
      await downloadMedia(m);
      toast(`Downloading ${route.kind} ${m.type}…`);
    };

    // 1. Data Instagram already loaded for the viewer.
    let reel = pageReel(route);
    let i = reel ? matchStory(reel, snap) : -1;
    if (!pickAll && i >= 0) return save(reel.media[i]);

    // 2. The URL names the story → fetch exactly that one.
    if (!pickAll && snap.pk) {
      const m = await storyByPk(route, snap.pk).catch(() => null);
      if (m) return save(m);
    }

    // 3. REST endpoints (Instagram keeps retiring these).
    if (!reel) {
      try {
        reel = await restReel(route);
      } catch (err) {
        const whose = route.username ? `@${route.username}'s stories` : 'this highlight';
        throw new Error(`Couldn't load ${whose} (${err.message}). Refresh the page and open the story again.`);
      }
      i = matchStory(reel, snap);
      if (!pickAll && i >= 0) return save(reel.media[i]);
    }

    const n = reel.media.length;
    if (!pickAll && n === 1) return save(reel.media[0]);
    const noun = route.kind === 'highlight' ? (n === 1 ? 'highlight item' : 'highlight items') : n === 1 ? 'story' : 'stories';
    openMenu(btn, reel, { label: `${n} ${noun} · tap to save`, current: i, tall: true });
  }

  async function onButtonClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const btn = e.currentTarget;
    if (btn.classList.contains('it-busy')) return;
    btn.classList.add('it-busy');
    try {
      if (storyRoute()) await handleStory(btn, e.shiftKey);
      else await handlePost(btn);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.classList.remove('it-busy');
    }
  }

  // ---------------------------------------------------------------- button injection

  function makeButton(refSvg, onStory) {
    return createButton({
      size: refSvg.getAttribute('width') || 24,
      color: getComputedStyle(refSvg).color, // match IG's icon colour (white on reels/stories)
      title: onStory ? 'Download this story (Shift+click: pick from all)' : 'Download (SaveKit)',
      onClick: onButtonClick,
    });
  }

  // Inject our button after an action icon (Share, or Comment when there's no Share).
  // minIcons: how many icons the action row holds — like/comment/share on posts (3),
  // like/share in the story footer or like/comment on private posts (2).
  // strict: skip instead of guessing when no such row is found.
  function injectAfter(refSvg, minIcons, onStory, strict = false) {
    const clickable = refSvg.closest('[role="button"], button') || refSvg.parentElement;
    if (!clickable?.parentElement) return;

    // Climb to the row that holds the action icons, so we land after the share
    // button's whole slot (icon + its count), not between the icon and the number.
    let slot = clickable;
    let row = clickable.parentElement;
    let found = false;
    for (let i = 0; row && i < 6; i++) {
      if (row.querySelectorAll('svg').length >= minIcons) {
        found = true;
        break;
      }
      slot = row;
      row = row.parentElement;
    }
    if (!found) {
      if (strict) return;
      slot = clickable;
      row = clickable.parentElement;
    }

    if (row.querySelector('.it-dl-btn')) return; // already injected here

    // The home feed puts counts as plain siblings right after the button
    // ([share icon][1.3K]); hop over them so we don't split the icon from its number.
    let anchor = slot;
    while (isCountLabel(anchor.nextElementSibling)) anchor = anchor.nextElementSibling;
    anchor.after(makeButton(refSvg, onStory));
  }

  // Does the same post already contain `selector`? Look within its article/dialog,
  // or a few levels up when there's no such wrapper (reels tab, post page).
  function postHas(svg, selector) {
    const box = svg.closest('article, [role="dialog"]');
    if (box) return !!box.querySelector(selector);
    let node = svg.parentElement;
    for (let i = 0; node && i < 6 && !node.matches('main'); i++, node = node.parentElement) {
      if (node.querySelector(selector)) return true;
    }
    return false;
  }

  function scan() {
    if (SKIP_PATHS.test(location.pathname)) return;
    const onStory = !!storyRoute();
    const icons = new Set();
    for (const svg of document.querySelectorAll(SHARE_SELECTOR)) {
      if (!svg.closest('nav')) icons.add(svg);
    }
    // These labels/shapes are also used by the sidebar "Messages" link — an <a>,
    // which real action buttons never are.
    for (const svg of document.querySelectorAll(SEND_SELECTOR)) {
      if (!svg.closest('a, nav')) icons.add(svg);
    }
    for (const poly of document.querySelectorAll(PLANE_SELECTOR)) {
      const svg = poly.closest('svg');
      if (svg && !svg.closest('a, nav')) icons.add(svg);
    }
    for (const svg of icons) {
      if (svg.closest('.it-dl-btn, .it-menu')) continue;
      try {
        injectAfter(svg, onStory ? 2 : 3, onStory);
      } catch (err) {
        console.debug('[SaveKit] inject failed', err);
      }
    }

    // Posts without a Share button (private accounts): go after Comment instead.
    if (onStory) return;
    const shareish = `.it-dl-btn, ${SHARE_SELECTOR}, ${SEND_SELECTOR}, ${PLANE_SELECTOR}`;
    for (const node of document.querySelectorAll(COMMENT_SELECTOR)) {
      const svg = node.closest('svg');
      // <a>: grid-tile hover overlays (likes/comments counts) — not an action bar.
      if (!svg || svg.closest('a, nav, .it-dl-btn, .it-menu')) continue;
      if (!svg.closest('article, [role="dialog"], main') || postHas(svg, shareish)) continue;
      try {
        injectAfter(svg, 2, false, true);
      } catch (err) {
        console.debug('[SaveKit] inject failed', err);
      }
    }
  }

  let scanQueued = false;
  new MutationObserver(() => {
    if (scanQueued) return;
    scanQueued = true;
    setTimeout(() => {
      scanQueued = false;
      scan();
    }, 300);
  }).observe(document.documentElement, { childList: true, subtree: true });
  scan();

  // ---------------------------------------------------------------- toolbar-icon fallback

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'it-download-current') return;
    (async () => {
      if (storyRoute()) return handleStory(null, false);
      const code = location.pathname.match(POST_RE)?.[1];
      if (!code) throw new Error('Open a post, reel or story first, or use the download button under a post.');
      const post = await getPost(code);
      await downloadAll(post);
      toast(`Downloading ${post.media.length} file${post.media.length > 1 ? 's' : ''}…`);
    })().catch((err) => toast(err.message, true));
  });
})();
