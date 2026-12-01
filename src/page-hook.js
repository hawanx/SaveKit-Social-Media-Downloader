// Runs in Instagram's own JS world (manifest "world": "MAIN") at document_start.
//
// Instagram's story viewer loads its data through its own GraphQL / XHR calls, and the
// first screen's data is embedded in <script type="application/json"> tags. This script
// keeps a small index of what was loaded:
//   - story reels:  "story:<username>" / "highlight:<id>"  → raw story items
//   - users:        username → user id
// so the content script doesn't depend on lookup endpoints Instagram keeps retiring.
// It only reads responses; it never changes or sends anything.
(() => {
  'use strict';
  if (window.__savekitHook) return;
  Object.defineProperty(window, '__savekitHook', { value: true });

  const INTERESTING = /\/(?:graphql|api\/v1|api\/graphql)\b/;
  const MAX_TEXT = 15e6;
  const users = new Map();
  const reels = new Map();
  const seenScripts = new WeakSet();

  const isMedia = (x) =>
    x && typeof x === 'object' && !Array.isArray(x) && (x.image_versions2 || x.video_versions) && (x.pk || x.id);

  const mediaPk = (x) =>
    String(x.pk_id || (typeof x.pk === 'string' ? x.pk : '') || String(x.id || '').split('_')[0] || x.pk || '');

  // A story reel container, not just any {items, user} (a profile feed looks like that too).
  function reelKey(r) {
    const id = String(r.id ?? '');
    if (id.startsWith('highlight:')) return id;
    if (!('latest_reel_media' in r || 'expiring_at' in r || 'reel_type' in r || 'seen' in r)) return null;
    const name = r.user?.username || r.owner?.username;
    return name ? `story:${name.toLowerCase()}` : null;
  }

  function addReel(key, items, username) {
    const prev = reels.get(key);
    const byPk = new Map(prev ? prev.items.map((it) => [mediaPk(it), it]) : []);
    for (const it of items) if (isMedia(it)) byPk.set(mediaPk(it), it);
    const merged = [...byPk.values()].sort((a, b) => (a.taken_at || 0) - (b.taken_at || 0));
    reels.set(key, { items: merged, username: username || prev?.username || null });
    if (reels.size > 300) reels.delete(reels.keys().next().value);
  }

  function harvest(root) {
    const stack = [root];
    let budget = 300000;
    while (stack.length && budget-- > 0) {
      const o = stack.pop();
      if (!o || typeof o !== 'object') continue;
      if (Array.isArray(o)) {
        for (const v of o) if (v && typeof v === 'object') stack.push(v);
        continue;
      }
      if (typeof o.username === 'string') {
        const id = String(o.pk_id || o.pk || o.id || '');
        if (/^\d+$/.test(id)) {
          users.set(o.username.toLowerCase(), id);
          if (users.size > 5000) users.delete(users.keys().next().value);
        }
      }
      if (Array.isArray(o.items) && o.items.some(isMedia)) {
        const key = reelKey(o);
        if (key) addReel(key, o.items, o.user?.username || o.owner?.username);
      }
      for (const k in o) {
        const v = o[k];
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  }

  function ingestText(text) {
    if (typeof text !== 'string' || text.length > MAX_TEXT) return;
    if (!/image_versions2|"username"/.test(text)) return;
    text = text.replace(/^for\s*\(;;\);/, '');
    try {
      harvest(JSON.parse(text));
      return;
    } catch {}
    // Streamed / multi-part responses: one JSON document per line.
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      try {
        harvest(JSON.parse(t));
      } catch {}
    }
  }

  // Server-rendered data for the first screen (direct visit to /stories/...).
  function scanScripts() {
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      if (seenScripts.has(s)) continue;
      seenScripts.add(s);
      ingestText(s.textContent);
    }
  }

  // ---- watch Instagram's own requests (read-only copies of the responses)
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : input?.url || String(input);
        if (INTERESTING.test(url)) {
          p.then((res) => res.clone().text().then(ingestText)).catch(() => {});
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
    if (INTERESTING.test(xhrUrls.get(this) || '')) {
      this.addEventListener('load', () => {
        try {
          if (this.responseType === '' || this.responseType === 'text') ingestText(this.responseText);
          else if (this.responseType === 'json') harvest(this.response);
        } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };

  // ---- answer the content script (isolated world) over DOM events; payloads are JSON strings
  document.addEventListener('savekit:query', (e) => {
    let q;
    try {
      q = JSON.parse(e.detail);
    } catch {
      return;
    }
    scanScripts();
    const reel = q.key ? reels.get(String(q.key).toLowerCase()) : null;
    const answer = {
      id: q.id,
      items: reel?.items || null,
      username: reel?.username || null,
      userId: q.username ? users.get(String(q.username).toLowerCase()) || null : null,
    };
    document.dispatchEvent(new CustomEvent('savekit:answer', { detail: JSON.stringify(answer) }));
  });
})();
