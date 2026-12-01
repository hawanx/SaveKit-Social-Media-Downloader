// Runs in Facebook's own JS world (manifest "world": "MAIN") at document_start.
//
// Facebook puts its media data in two places:
//   - the page HTML, as <script type="application/json"> blocks. This is the "page source"
//     that fdownloader's private-video page asks you to copy and paste into its form;
//   - its GraphQL responses (/api/graphql/) as you scroll and open things.
// Both carry the CDN links:
//   videos: browser_native_hd_url / browser_native_sd_url (older: playable_url_quality_hd /
//           playable_url), plus DASH tracks (separate video and audio files);
//   photos: image / viewer_image { uri, width, height } on objects with __typename "Photo".
// This script keeps a read-only index of them by media id and answers the content script
// over DOM events. To tell which video a <video> element is playing it reads the player's
// React props and hook state, matches its length against the index, and notes which video
// files the player has been downloading. It never changes or sends anything.
(() => {
  'use strict';
  if (window.__savekitFbHook) return;
  Object.defineProperty(window, '__savekitFbHook', { value: true });

  const INTERESTING = /\/(?:api\/graphql|ajax\/)/;
  const VIDEO_FILE = /^https:\/\/video[^/?#]*\.fbcdn\.net\//;
  const HAS_MEDIA = /browser_native_|playable_url|progressive_url|"Photo"|"Video"|viewer_image|all_subattachments|dash_prefetch|manifest_xml/;
  const MAX_TEXT = 30e6;
  const NUM_ID = /^\d{5,}$/;
  const CDN = /^https:\/\/[^/?#]+\.(?:fbcdn\.net|cdninstagram\.com)\//;
  const SKIP_IMAGE_KEY = /blur|preview|thumbnail|tiny|lowres|placeholder|profile|avatar|icon/i;

  const videos = new Map(); // video id → { hd, sd, dash, thumb, owner, duration }
  const photos = new Map(); // photo id → { uri, width, height, area, owner }
  const groups = new Map(); // media id → [{ type, id }, …] for multi-photo/video posts
  const assets = new Map(); // xpv_asset_id (inside a link's efg param) → video id
  const segments = []; // video files the player fetched lately, newest first
  const stats = { ingested: 0, withMedia: 0, responses: 0, segmentRequests: 0 };
  const pendingScripts = [];
  const seenScripts = new WeakSet();

  const isUrl = (u) => typeof u === 'string' && CDN.test(u);
  const numId = (v) => {
    const s = v == null ? '' : String(v);
    return NUM_ID.test(s) ? s : null;
  };
  const nameOf = (o) => (o && typeof o.name === 'string' && o.name.trim()) || null;

  function trim(map, max) {
    while (map.size > max) map.delete(map.keys().next().value);
  }

  function fiberOf(node) {
    const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    return key ? node[key] : null;
  }

  // Facebook's player creates the <video> element itself (outside React), so start from
  // the nearest ancestor that React rendered.
  function fiberFrom(node) {
    for (let n = node, up = 0; n && up < 15; n = n.parentElement, up++) {
      const fiber = fiberOf(n);
      if (fiber) return { fiber, up };
    }
    return { fiber: null, up: -1 };
  }

  // ---------------------------------------------------------------- extracting media

  // Progressive (single-file, with sound) links on a video object.
  function videoUrls(o) {
    const legacy = (o.videoDeliveryLegacyFields && typeof o.videoDeliveryLegacyFields === 'object' && o.videoDeliveryLegacyFields) || {};
    let hd =
      [o.browser_native_hd_url, legacy.browser_native_hd_url, o.playable_url_quality_hd, o.hd_src, o.hd_src_no_ratelimit, o.hdSrc].find(isUrl) || null;
    let sd =
      [o.browser_native_sd_url, legacy.browser_native_sd_url, o.playable_url, o.sd_src, o.sd_src_no_ratelimit, o.sdSrc].find(isUrl) || null;
    const result = o.videoDeliveryResponseFragment?.videoDeliveryResponseResult || o.videoDeliveryResponseResult;
    const progressive = result?.progressive_urls;
    if (Array.isArray(progressive)) {
      for (const p of progressive) {
        if (!isUrl(p?.progressive_url)) continue;
        if (String(p.metadata?.quality || '').toUpperCase() === 'HD') hd ||= p.progressive_url;
        else sd ||= p.progressive_url;
      }
    }
    return { hd, sd };
  }

  function durationOf(o) {
    const ms = +o.playable_duration_in_ms || +o.duration_in_ms;
    if (ms > 0) return ms / 1000;
    const s = +o.length_in_second || +o.playable_duration || +o.duration_s;
    return s > 0 ? s : null;
  }

  // Facebook video links carry `efg`: base64 JSON with the video id / asset id / length.
  function efgOf(url) {
    try {
      const raw = new URL(url).searchParams.get('efg');
      if (!raw) return null;
      const text = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
      const field = (k) => (text.match(new RegExp(`"${k}"\\s*:\\s*"?(\\d+(?:\\.\\d+)?)`)) || [])[1] || null;
      return { videoId: numId(field('video_id')), assetId: numId(field('xpv_asset_id')), duration: +field('duration_s') || null, text: text.slice(0, 240) };
    } catch {
      return null;
    }
  }

  // Best video track + best audio track from DASH representations. Each base_url is a
  // whole file, so it can be downloaded as-is (but video and audio are separate).
  function dashOf(reps) {
    let video = null;
    let audio = null;
    for (const r of Array.isArray(reps) ? reps : []) {
      if (!isUrl(r?.base_url)) continue;
      const mime = String(r.mime_type || r.mimeType || '');
      const area = (+r.width || 0) * (+r.height || 0);
      const bw = +r.bandwidth || 0;
      if (mime.startsWith('video')) {
        if (!video || area > video.area || (area === video.area && bw > video.bw)) video = { url: r.base_url, area, bw, height: +r.height || 0 };
      } else if (mime.startsWith('audio')) {
        if (!audio || bw > audio.bw) audio = { url: r.base_url, bw };
      }
    }
    return video ? { video: video.url, audio: audio?.url || null, height: video.height } : null;
  }

  const decodeXml = (s) =>
    s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');

  // DASH manifest (XML string). Parsed with regexes: DOMParser is a Trusted Types sink here.
  function parseMpd(xml) {
    if (typeof xml !== 'string' || !xml.includes('<Representation')) return null;
    const reps = [];
    for (const set of xml.split(/<AdaptationSet\b/).slice(1)) {
      const setMime = (set.match(/^[^>]*\b(?:mimeType|contentType)="([^"]+)"/) || [])[1] || '';
      for (const rep of set.split(/<Representation\b/).slice(1)) {
        const attr = (n) => (rep.match(new RegExp(`^[^>]*\\b${n}="([^"]*)"`)) || [])[1];
        const base = (rep.match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1];
        if (!base) continue;
        reps.push({
          base_url: decodeXml(base.trim()),
          mime_type: attr('mimeType') || setMime,
          width: attr('width'),
          height: attr('height'),
          bandwidth: attr('bandwidth'),
        });
      }
    }
    return dashOf(reps);
  }

  function mpdOf(o) {
    const result = o.videoDeliveryResponseFragment?.videoDeliveryResponseResult || o.videoDeliveryResponseResult;
    const xml =
      [o.dash_manifest, o.dash_manifest_xml_string, o.manifest_xml].find((x) => typeof x === 'string') ||
      (Array.isArray(result?.dash_manifests) ? result.dash_manifests.map((d) => d?.manifest_xml).find((x) => typeof x === 'string') : null);
    return xml ? parseMpd(xml) : null;
  }

  const thumbOf = (o) =>
    [o.preferred_thumbnail?.image?.uri, o.thumbnailImage?.uri, o.thumbnail?.uri, o.first_frame_thumbnail, o.image?.uri].find(isUrl) || null;

  // The largest {uri, width, height} directly on a Photo object (image, viewer_image, …).
  function bestImage(o) {
    let best = null;
    for (const k in o) {
      if (SKIP_IMAGE_KEY.test(k)) continue;
      const v = o[k];
      if (!v || typeof v !== 'object' || !isUrl(v.uri)) continue;
      const width = +v.width || 0;
      const height = +v.height || 0;
      if (!best || width * height > best.area) best = { uri: v.uri, width, height, area: width * height };
    }
    return best;
  }

  function mergeVideo(id, data) {
    const prev = videos.get(id);
    const next = prev ? { ...prev } : { hd: null, sd: null, dash: null, thumb: null, owner: null, ownerId: null, duration: null };
    for (const k in data) if (data[k]) next[k] = data[k]; // newer links are fresher (they're signed and expire)
    for (const u of [next.hd, next.sd, next.dash?.video]) {
      if (!u || u === prev?.hd || u === prev?.sd || u === prev?.dash?.video) continue;
      const e = efgOf(u);
      if (e?.assetId) assets.set(e.assetId, id);
      if (!next.duration && e?.duration) next.duration = e.duration;
    }
    trim(assets, 8000);
    videos.delete(id);
    videos.set(id, next);
    trim(videos, 3000);
  }

  function mergePhoto(id, o) {
    const img = bestImage(o);
    const prev = photos.get(id);
    const best = img && (!prev || img.area >= prev.area) ? img : prev;
    if (!best) return;
    photos.delete(id);
    photos.set(id, { uri: best.uri, width: best.width, height: best.height, area: best.area, owner: nameOf(o.owner) || prev?.owner || null });
    trim(photos, 5000);
  }

  function addGroup(nodes) {
    const list = [];
    const seen = new Set();
    for (const n of nodes) {
      const m = n?.media || n;
      const id = numId(m?.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      list.push({ id, type: m.__typename === 'Video' ? 'video' : 'photo' });
    }
    if (list.length < 2) return;
    for (const it of list) groups.set(it.id, list);
    trim(groups, 5000);
  }

  // Walks the JSON in document order. `found` (optional) collects the media ids seen.
  function harvest(root, found) {
    const stack = [root];
    let budget = 500000;
    while (stack.length && budget-- > 0) {
      const o = stack.pop();
      if (!o || typeof o !== 'object') continue;
      if (Array.isArray(o)) {
        for (let i = o.length - 1; i >= 0; i--) if (o[i] && typeof o[i] === 'object') stack.push(o[i]);
        continue;
      }
      const tn = o.__typename;
      const urls = videoUrls(o);
      if (tn === 'Video' || urls.hd || urls.sd) {
        const id = numId(o.videoId) || numId(o.video_id) || numId(o.id);
        if (id) {
          const known = videos.get(id);
          const dash = urls.hd || urls.sd || known?.hd || known?.sd ? null : mpdOf(o);
          mergeVideo(id, {
            ...urls,
            dash,
            thumb: thumbOf(o),
            owner: nameOf(o.owner) || nameOf(o.video_owner),
            ownerId: numId(o.owner?.id) || numId(o.video_owner?.id),
            duration: durationOf(o),
          });
          found?.videos.add(id);
        }
      }
      if (tn === 'Photo') {
        const id = numId(o.id);
        if (id) {
          mergePhoto(id, o);
          found?.photos.add(id);
        }
      }
      const prefetch = o.all_video_dash_prefetch_representations;
      if (Array.isArray(prefetch)) {
        for (const r of prefetch) {
          const id = numId(r?.video_id);
          const dash = id && dashOf(r.representations);
          if (dash) {
            mergeVideo(id, { dash });
            found?.videos.add(id);
          }
        }
      }
      const subs = o.all_subattachments?.nodes;
      if (Array.isArray(subs)) addGroup(subs);
      const keys = Object.keys(o);
      for (let i = keys.length - 1; i >= 0; i--) {
        const v = o[keys[i]];
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  }

  function ingestText(text, found) {
    stats.ingested++;
    if (typeof text !== 'string' || text.length > MAX_TEXT || !HAS_MEDIA.test(text)) return;
    stats.withMedia++;
    text = text.replace(/^for\s*\(;;\);/, '');
    try {
      harvest(JSON.parse(text), found);
      return;
    } catch {}
    // Streamed GraphQL responses: one JSON document per line.
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      try {
        harvest(JSON.parse(t), found);
      } catch {}
    }
  }

  // A whole page's HTML (fetched by the content script): index its JSON blocks.
  const JSON_SCRIPT = /<script\b[^>]*\btype="application\/json"[^>]*>([\s\S]*?)<\/script>/gi;
  function ingestHtml(html, found) {
    if (typeof html !== 'string') return;
    for (const m of html.matchAll(JSON_SCRIPT)) ingestText(m[1], found);
  }

  // Server-rendered data. Facebook may remove these tags after reading them, so keep a
  // reference as they're added and parse them when first needed (by then they're complete).
  function drainScripts() {
    const all = [...pendingScripts.splice(0), ...document.querySelectorAll('script[type="application/json"]')];
    for (const s of all) {
      if (seenScripts.has(s)) continue;
      seenScripts.add(s);
      ingestText(s.textContent);
    }
  }
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeName === 'SCRIPT' && n.type === 'application/json' && pendingScripts.length < 1000) pendingScripts.push(n);
      }
    }
  }).observe(document, { childList: true, subtree: true });

  // The player downloads its video in pieces from video*.fbcdn.net; each request's efg
  // names the video. Newest first.
  function noteSegment(url) {
    stats.segmentRequests++;
    const e = efgOf(url);
    if (!e || (!e.videoId && !e.assetId)) return;
    const key = e.videoId || `a${e.assetId}`;
    const i = segments.findIndex((s) => (s.videoId || `a${s.assetId}`) === key);
    if (i >= 0) segments.splice(i, 1);
    segments.unshift({ ...e, at: Date.now() });
    if (segments.length > 30) segments.length = 30;
  }

  // ---------------------------------------------------------------- which video is this <video>?

  const ID_KEYS = ['videoFBID', 'videoId', 'videoID', 'video_id', 'videoFbid'];
  const LINK_KEYS = ['permalink_url', 'permalinkUrl', 'permalink', 'url', 'href', 'shareable_url', 'video_url', 'videoUrl'];
  const SKIP_PROPS = new Set(['children', '_owner', 'ref', 'key', 'return', 'stateNode', 'sibling', 'child', 'alternate', 'next', 'queue', 'baseQueue']);

  // {…} literals / JSON objects (from any realm), not class instances.
  const isPlain = (o) => {
    const proto = Object.getPrototypeOf(o);
    return proto === null || Object.getPrototypeOf(proto) === null;
  };

  function videoIdInLink(s) {
    if (typeof s !== 'string' || !/^(https:\/\/(www|web|m)\.facebook\.com)?\//.test(s)) return null;
    const m = s.match(/\/reels?\/(\d{5,})/) || s.match(/\/videos\/(?:[^/?#]+\/)?(\d{5,})/) || (/\/(watch|video\.php)/.test(s) && s.match(/[?&]v=(\d{5,})/));
    return m ? m[1] : null;
  }

  // Look through one value a few levels deep (plain objects only: class instances such as
  // the Relay store hold every video on the page). Sets out.id once it's sure, and keeps
  // going through the same value for links that sit next to the id.
  function probeValue(root, out, maxDepth, budget) {
    const stack = [[root, 0]];
    while (stack.length && budget-- > 0) {
      const [o, depth] = stack.pop();
      if (!o || typeof o !== 'object' || o.$$typeof || o.nodeType) continue;
      if (Array.isArray(o)) {
        if (depth < maxDepth) for (const v of o.slice(0, 30)) if (v && typeof v === 'object') stack.push([v, depth + 1]);
        continue;
      }
      if (!isPlain(o)) continue;
      const urls = videoUrls(o);
      out.hd ||= urls.hd;
      out.sd ||= urls.sd;
      if (!out.id) {
        let id = null;
        let how = null;
        for (const k of ID_KEYS) if (!id && (id = numId(o[k]))) how = k;
        if (!id && o.__typename === 'Video' && (id = numId(o.id))) how = 'Video.id';
        // A bare id / Relay record id counts only if the index knows it as a video.
        for (const k of ['id', '__id']) if (!id && videos.has(String(o[k]))) (id = String(o[k])), (how = `known ${k}`);
        for (const k of LINK_KEYS) if (!id && (id = videoIdInLink(o[k]))) how = `link ${k}`;
        if (id) {
          out.id = id;
          out.how = how;
        }
      }
      if (depth < maxDepth) {
        for (const k in o) {
          if (SKIP_PROPS.has(k)) continue;
          const v = o[k];
          if (v && typeof v === 'object') stack.push([v, depth + 1]);
        }
      }
    }
  }

  // Props, then hook state (Relay keeps fragment data in hooks, not props).
  function probeFiber(fiber, out) {
    probeValue(fiber.memoizedProps, out, 4, 400);
    let hook = fiber.memoizedState;
    for (let n = 0; hook && typeof hook === 'object' && n < 20 && !out.id; n++) {
      if ('memoizedState' in hook && 'next' in hook) {
        probeValue(hook.memoizedState, out, 3, 150);
        hook = hook.next;
      } else {
        probeValue(hook, out, 2, 150); // class component state
        break;
      }
    }
  }

  // Walk up the React tree from the element; the nearest component that knows a video id
  // is the player. Stop there so we don't pick up a neighbouring post's video.
  function probeElement(node) {
    const out = { id: null, hd: null, sd: null, how: null };
    let { fiber, up } = fiberFrom(node);
    out.fiberUp = up;
    for (let i = 0; fiber && i < 400; i++, fiber = fiber.return) {
      try {
        probeFiber(fiber, out);
      } catch {}
      if (out.id) {
        out.how += ` @${i}`;
        break;
      }
    }
    if (node.tagName === 'VIDEO') {
      const d = node.duration;
      out.duration = Number.isFinite(d) && d > 0 ? d : null;
      out.playing = !node.paused && !node.ended;
      // Indexed videos of the same length.
      out.durationMatches = [];
      if (out.duration) {
        for (const [id, v] of videos) {
          if (v.duration && Math.abs(v.duration - out.duration) <= 0.6) out.durationMatches.push(id);
          if (out.durationMatches.length >= 10) break;
        }
      }
      // Videos the player fetched lately (same length, when we know it).
      out.recent = [];
      for (const s of segments) {
        if (out.duration && s.duration && Math.abs(s.duration - out.duration) > 1.5) continue;
        const id = s.videoId || assets.get(s.assetId);
        if (id && !out.recent.includes(id)) out.recent.push(id);
        if (out.recent.length >= 5) break;
      }
    }
    return out;
  }

  // URLs in a link's React props (Facebook only fills in some hrefs on hover).
  function linksOf(node) {
    const urls = new Set();
    let { fiber } = fiberFrom(node);
    for (let i = 0; fiber && i < 10; i++, fiber = fiber.return) {
      try {
        collectLinks(fiber.memoizedProps, urls, 0);
      } catch {}
    }
    return [...urls].slice(0, 10);
  }
  function collectLinks(o, urls, depth) {
    if (!o || typeof o !== 'object' || Array.isArray(o) || o.$$typeof || o.nodeType || !isPlain(o)) return;
    for (const k in o) {
      if (SKIP_PROPS.has(k)) continue;
      const v = o[k];
      if (typeof v === 'string') {
        if (/url|href|uri|link/i.test(k) && /^(https:\/\/(www|web|m)\.facebook\.com)?\/[^/#\s]/.test(v)) urls.add(v);
      } else if (v && typeof v === 'object' && depth < 2) {
        collectLinks(v, urls, depth + 1);
      }
    }
  }

  // ---------------------------------------------------------------- debug report (Alt+click)

  const DEBUG_KEY = /video|^id$|Id$|ID$|url|src|permalink|story|post|media|attachment|fbid|href/i;
  function summarize(v) {
    if (v == null || typeof v === 'boolean' || typeof v === 'number') return String(v);
    if (typeof v === 'string') return JSON.stringify(v.slice(0, 90));
    if (typeof v === 'function') return 'fn';
    if (Array.isArray(v)) return `[${v.length}]`;
    if (typeof v === 'object') {
      const keys = Object.keys(v).slice(0, 10).join(',');
      return `{${typeof v.__typename === 'string' ? v.__typename + ': ' : ''}${keys}}`;
    }
    return typeof v;
  }

  function debugInfo(node) {
    const info = {
      index: { ...stats, videos: videos.size, photos: photos.size, groups: groups.size, assets: assets.size, scripts: document.querySelectorAll('script[type="application/json"]').length },
      lastVideos: [...videos].slice(-4).map(([id, v]) => ({ id, hd: !!v.hd, sd: !!v.sd, dash: !!v.dash, duration: v.duration, owner: v.owner, ownerId: v.ownerId })),
      segments: segments.slice(0, 4).map((s) => ({ videoId: s.videoId, assetId: s.assetId, mapped: assets.get(s.assetId) || null, duration: s.duration, efg: s.text })),
    };
    if (!node) return info;
    info.probe = probeElement(node);
    // "__…" expando keys on the element and a few ancestors (shows React's key prefix).
    info.expandos = [];
    for (let n = node, i = 0; n && i < 4; n = n.parentElement, i++) {
      info.expandos.push(`${i}: ${Object.keys(n).filter((k) => k.startsWith('__')).map((k) => k.slice(0, 24)).join(', ') || '-'}`);
    }
    info.tree = [];
    let last = '';
    let { fiber } = fiberFrom(node);
    for (let i = 0; fiber && i < 400 && info.tree.length < 150; i++, fiber = fiber.return) {
      try {
        const t = fiber.type;
        const name = typeof t === 'string' ? t : t?.displayName || t?.name || '';
        const hits = [];
        const props = fiber.memoizedProps;
        if (props && typeof props === 'object') {
          for (const k of Object.keys(props).slice(0, 80)) if (DEBUG_KEY.test(k)) hits.push(`${k}=${summarize(props[k])}`);
        }
        if (hits.length || (name && name !== last && typeof t !== 'string')) {
          info.tree.push(`${i} ${name || '?'}${hits.length ? ' | ' + hits.slice(0, 8).join(' ; ') : ''}`);
        }
        last = name;
      } catch {}
    }
    return info;
  }

  // ---------------------------------------------------------------- watch Facebook's requests

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : input?.url || String(input);
        if (VIDEO_FILE.test(url)) noteSegment(url);
        else if (INTERESTING.test(url)) {
          stats.responses++;
          p.then((res) => res.clone().text().then((t) => ingestText(t))).catch(() => {});
        }
      } catch {}
      return p;
    };
  }

  const xhrUrls = new WeakMap();
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      xhrUrls.set(this, String(url));
    } catch {}
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    try {
      const url = xhrUrls.get(this) || '';
      if (VIDEO_FILE.test(url)) noteSegment(url);
      else if (INTERESTING.test(url)) {
        stats.responses++;
        this.addEventListener('load', () => {
          try {
            if (this.responseType === '' || this.responseType === 'text') ingestText(this.responseText);
            else if (this.responseType === 'json') harvest(this.response);
          } catch {}
        });
      }
    } catch {}
    return origSend.apply(this, arguments);
  };

  // ---------------------------------------------------------------- answer the content script
  //
  // Query (JSON string): { id, html?, tokens?, linkTokens?, videoIds?, photoIds?, debug? }
  //   html       – a page's HTML to index first; answer.found lists the media ids in it
  //   tokens     – <video> elements tagged data-it-fb="<token>": which video is each?
  //   linkTokens – <a> elements tagged the same way: URLs in their React props
  //   debug      – a token (or true): include a debug report
  // Answer: { id, probes, links, found, videos: {id: …}, photos: {id: …}, groups: {id: [..]}, debug }

  const byToken = (token) => document.querySelector(`[data-it-fb="${CSS.escape(String(token))}"]`);

  function answer(q) {
    const out = { id: q.id, probes: {}, links: {}, found: null, videos: {}, photos: {}, groups: {} };
    if (q.html) {
      const found = { videos: new Set(), photos: new Set() };
      ingestHtml(q.html, found);
      out.found = { videos: [...found.videos].slice(0, 60), photos: [...found.photos].slice(0, 60) };
    }
    drainScripts();
    const wantVideos = new Set([...(q.videoIds || []), ...(out.found?.videos || [])].map(String));
    const wantPhotos = new Set([...(q.photoIds || []), ...(out.found?.photos || [])].map(String));
    for (const token of q.tokens || []) {
      const node = byToken(token);
      if (!node) continue;
      const probe = probeElement(node);
      out.probes[token] = probe;
      for (const id of [probe.id, ...(probe.durationMatches || []), ...(probe.recent || [])]) if (id) wantVideos.add(id);
    }
    for (const token of q.linkTokens || []) {
      const node = byToken(token);
      if (node) out.links[token] = linksOf(node);
    }
    for (const id of [...wantPhotos, ...wantVideos]) {
      const group = groups.get(id);
      if (!group) continue;
      out.groups[id] = group;
      for (const m of group) (m.type === 'video' ? wantVideos : wantPhotos).add(m.id);
    }
    for (const id of wantVideos) if (videos.has(id)) out.videos[id] = videos.get(id);
    for (const id of wantPhotos) if (photos.has(id)) out.photos[id] = photos.get(id);
    if (q.debug) out.debug = debugInfo(q.debug === true ? null : byToken(q.debug));
    return out;
  }

  document.addEventListener('savekit-fb:query', (e) => {
    let q;
    try {
      q = JSON.parse(e.detail);
    } catch {
      return;
    }
    let out;
    try {
      out = answer(q);
    } catch (err) {
      out = { id: q.id, error: String(err?.message || err), probes: {}, links: {}, found: null, videos: {}, photos: {}, groups: {} };
    }
    document.dispatchEvent(new CustomEvent('savekit-fb:answer', { detail: JSON.stringify(out) }));
  });
})();
