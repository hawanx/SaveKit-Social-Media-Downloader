// Runs in X's (Twitter's) own JS world (manifest "world": "MAIN") at document_start.
//
// x.com loads every post through its GraphQL API (/i/api/graphql/…/HomeTimeline,
// TweetDetail, UserTweets, SearchTimeline …). Each post's JSON carries its media:
//   legacy.extended_entities.media[] → photos: media_url_https
//                                     → videos / GIFs: video_info.variants[] (mp4 at several bitrates)
// This script keeps a read-only index of that, by post id, and answers the content script
// over DOM events. It never changes or sends anything.
(() => {
  'use strict';
  if (window.__savekitXHook) return;
  Object.defineProperty(window, '__savekitXHook', { value: true });

  const INTERESTING = /\/i\/api\/|\/\/api\.(?:x|twitter)\.com\/|\/graphql\//;
  const HAS_MEDIA = /extended_entities|video_info|media_url_https|mediaDetails|unified_card/;
  const MAX_TEXT = 30e6;
  const NUM_ID = /^\d{5,25}$/;
  const MEDIA_HOST = /^https:\/\/(?:video|pbs)\.twimg\.com\//;

  const tweets = new Map(); // post id → { id, user, media: [{ type, url, thumb, key }], quoted, retweeted }
  const stats = { responses: 0, withMedia: 0 };

  const numId = (v) => (v != null && NUM_ID.test(String(v)) ? String(v) : null);
  const isUrl = (u) => typeof u === 'string' && MEDIA_HOST.test(u);

  function withName(u, name) {
    try {
      const url = new URL(u);
      url.searchParams.set('name', name);
      return url.href;
    } catch {
      return u;
    }
  }

  // extended_entities.media[] (or the embed API's mediaDetails[]) → downloadable files.
  function mediaList(list) {
    const out = [];
    for (const m of Array.isArray(list) ? list : []) {
      if (!m || typeof m !== 'object') continue;
      const thumb = isUrl(m.media_url_https) ? withName(m.media_url_https, 'small') : '';
      const key = String(m.media_key || m.id_str || '');
      if ((m.type === 'video' || m.type === 'animated_gif') && m.video_info) {
        const best = (m.video_info.variants || [])
          .filter((v) => v && v.content_type === 'video/mp4' && isUrl(v.url))
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
        if (best) out.push({ type: 'video', url: best.url, thumb, key, gif: m.type === 'animated_gif' });
      } else if (m.type === 'photo' && isUrl(m.media_url_https)) {
        out.push({ type: 'image', url: withName(m.media_url_https, 'orig'), thumb, key });
      }
    }
    return out;
  }

  // Video ads and some links use a "unified card" instead of extended_entities.
  function cardMedia(card) {
    try {
      const values = card?.legacy?.binding_values || card?.binding_values;
      const list = Array.isArray(values) ? values : Object.entries(values || {}).map(([key, value]) => ({ key, value }));
      const unified = list.find((b) => b?.key === 'unified_card')?.value?.string_value;
      if (!unified) return [];
      return mediaList(Object.values(JSON.parse(unified).media_entities || {}));
    } catch {
      return [];
    }
  }

  function save(id, data) {
    const prev = tweets.get(id);
    tweets.delete(id);
    tweets.set(id, {
      id,
      user: data.user || prev?.user || null,
      media: data.media.length ? data.media : prev?.media || [],
      quoted: data.quoted || prev?.quoted || null,
      retweeted: data.retweeted || prev?.retweeted || null,
    });
    while (tweets.size > 5000) tweets.delete(tweets.keys().next().value);
  }

  const resultId = (r) => numId(r?.rest_id) || numId(r?.tweet?.rest_id);

  // GraphQL shape: { __typename: "Tweet", rest_id, core.user_results, legacy: { full_text, extended_entities … } }
  function addGraphqlTweet(o, legacy) {
    const id = numId(o.rest_id) || numId(legacy.id_str);
    if (!id) return;
    let media = mediaList(legacy.extended_entities?.media || legacy.entities?.media);
    if (!media.length) media = cardMedia(o.card);
    const user = o.core?.user_results?.result;
    save(id, {
      media,
      user: user?.core?.screen_name || user?.legacy?.screen_name || null,
      quoted: resultId(o.quoted_status_result?.result) || numId(legacy.quoted_status_id_str),
      retweeted: resultId(legacy.retweeted_status_result?.result),
    });
  }

  // REST v1.1 / embed API shape: { id_str, user: { screen_name }, extended_entities | mediaDetails, quoted_tweet }
  function addFlatTweet(o) {
    const id = numId(o.id_str);
    if (!id) return;
    save(id, {
      media: mediaList(o.mediaDetails || o.extended_entities?.media || o.entities?.media),
      user: o.user?.screen_name || null,
      quoted: numId(o.quoted_tweet?.id_str) || numId(o.quoted_status_id_str),
      retweeted: numId(o.retweeted_status?.id_str),
    });
  }

  function harvest(root) {
    const stack = [root];
    let budget = 400000;
    while (stack.length && budget-- > 0) {
      const o = stack.pop();
      if (!o || typeof o !== 'object') continue;
      if (Array.isArray(o)) {
        for (const v of o) if (v && typeof v === 'object') stack.push(v);
        continue;
      }
      const legacy = o.legacy && typeof o.legacy === 'object' ? o.legacy : null;
      // Users have rest_id + legacy too; posts are the ones with text / a conversation.
      if (legacy && ('full_text' in legacy || 'conversation_id_str' in legacy)) addGraphqlTweet(o, legacy);
      else if (!legacy && o.id_str && ('mediaDetails' in o || 'extended_entities' in o || 'full_text' in o || 'text' in o)) addFlatTweet(o);
      for (const k in o) {
        const v = o[k];
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  }

  function ingestText(text) {
    if (typeof text !== 'string' || text.length > MAX_TEXT || !HAS_MEDIA.test(text)) return;
    stats.withMedia++;
    try {
      harvest(JSON.parse(text));
    } catch {}
  }

  // ---------------------------------------------------------------- watch X's own requests

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : input?.url || String(input);
        if (INTERESTING.test(url)) {
          stats.responses++;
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
      stats.responses++;
      this.addEventListener('load', () => {
        try {
          if (this.responseType === '' || this.responseType === 'text') ingestText(this.responseText);
          else if (this.responseType === 'json') harvest(this.response);
        } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };

  // ---------------------------------------------------------------- answer the content script
  //
  // Query (JSON string): { id, ids?: [post ids], json?: <object to index first, e.g. embed API data> }
  // Answer: { id, tweets: { postId: {…} } } — each asked post plus the posts it quotes / reposts.

  document.addEventListener('savekit-x:query', (e) => {
    let q;
    try {
      q = JSON.parse(e.detail);
    } catch {
      return;
    }
    const out = { id: q.id, tweets: {}, stats: { ...stats, indexed: tweets.size } };
    try {
      if (q.json) harvest(q.json);
      const want = [...(q.ids || [])].map(String);
      for (let i = 0; i < want.length && i < 50; i++) {
        const t = tweets.get(want[i]);
        if (!t) continue;
        out.tweets[t.id] = t;
        for (const rel of [t.quoted, t.retweeted]) if (rel && !want.includes(rel)) want.push(rel);
      }
    } catch (err) {
      out.error = String(err?.message || err);
    }
    document.dispatchEvent(new CustomEvent('savekit-x:answer', { detail: JSON.stringify(out) }));
  });
})();
