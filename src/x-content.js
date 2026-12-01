// SaveKit for X / Twitter (content script, isolated world).
//
// X's share menu has a "Download video" item that only works with Premium (it opens an
// upsell otherwise). The video file itself is already in the post's data that X loads:
// video_info.variants[] holds direct mp4 links on video.twimg.com.
//  1. x-hook.js (X's own JS world) indexes the media of every post X loads.
//  2. We remember which post's Share button you pressed.
//  3. Clicking "Download video" in that menu downloads the best-quality mp4 ourselves;
//     X never sees the click, so no Premium popup. Menus without a download item (photo
//     posts) get our own "Download image(s)" / "Download media" item.
//  4. Post not in the index: X's public embed API (cdn.syndication.twimg.com), fetched by
//     the background worker.
(() => {
  'use strict';
  const T = globalThis.SaveKit;
  if (!T) return;
  const { toast, downloadIcon, downloadMedia, openMenu } = T;

  // X's own item (English UI): "Download video", maybe "Download GIF" / "Download media".
  const DOWNLOAD_ITEM = /^download( (videos?|images?|photos?|media|gifs?))?$/i;
  // Items that only the Share menu has, so we know which menu we're in.
  const SHARE_MENU_ITEM = /^(copy link|share post via|send via (chat|direct message))/i;
  const STATUS_RE = /\/status(?:es)?\/(\d{5,25})/;
  const OURS = 'data-it-x';

  const itemText = (item) => (item?.textContent || '').replace(/\s+/g, ' ').trim();
  const isDownloadItem = (item) => !!item && (item.hasAttribute(OURS) || DOWNLOAD_ITEM.test(itemText(item)));

  // ---------------------------------------------------------------- which post?

  // The Share button (any action button) pressed last, and its post.
  let lastButton = null;
  let lastArticle = null;
  function remember(e) {
    const b = e.target?.closest?.('button, [role="button"]');
    if (!b || b.closest('[role="menu"], .it-menu')) return;
    lastButton = b;
    lastArticle = b.closest('article');
  }
  window.addEventListener('pointerdown', remember, true);
  window.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && remember(e), true);

  // The post's own id (its timestamp link) first, then any quoted post inside it.
  // No post around (photo/video viewer): the URL's /status/<id>.
  function postIds(article) {
    const ids = [];
    if (article) {
      for (const t of article.querySelectorAll('a[href*="/status/"] time')) {
        const id = t.closest('a').getAttribute('href').match(STATUS_RE)?.[1];
        if (id && !ids.includes(id)) ids.push(id);
      }
    }
    const here = location.pathname.match(STATUS_RE)?.[1];
    if (here && !ids.length) ids.push(here);
    return ids;
  }

  // ---------------------------------------------------------------- talking to x-hook.js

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
    document.addEventListener('savekit-x:answer', onAnswer);
    try {
      document.dispatchEvent(new CustomEvent('savekit-x:query', { detail: JSON.stringify({ id, ...query }) }));
    } finally {
      document.removeEventListener('savekit-x:answer', onAnswer);
    }
    return answer;
  }

  const safe = (s) => String(s || 'twitter').replace(/[^\w.-]/g, '_');

  // The post's own media; else what it reposts; else what it quotes.
  function pickMedia(ids, tweets) {
    for (const id of ids) {
      const t = tweets[id];
      for (const candidate of [t, tweets[t?.retweeted], tweets[t?.quoted]]) {
        if (!candidate?.media?.length) continue;
        const n = candidate.media.length;
        return candidate.media.map((m, i) => ({
          ...m,
          name: `${safe(candidate.user)}_${candidate.id}${n > 1 ? `_${i + 1}` : ''}`,
        }));
      }
    }
    return [];
  }

  // Not loaded by the page: X's public embed API (public posts only).
  function embedApi(id) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'it-x-embed', id }, (res) => {
          resolve(chrome.runtime.lastError || !res?.ok ? null : res.data);
        });
      } catch {
        resolve(null);
      }
    });
  }

  async function mediaFor(ids) {
    const first = askPage({ ids });
    if (!first) throw new Error("SaveKit isn't running in this tab yet. Refresh the page and try again.");
    let media = pickMedia(ids, first.tweets);
    if (media.length) return media;
    for (const id of ids) {
      const data = await embedApi(id);
      if (!data) continue;
      const again = askPage({ ids, json: data }); // the hook indexes the embed data too
      media = pickMedia(ids, again?.tweets || {});
      if (media.length) return media;
    }
    throw new Error("Couldn't find a video or photo in this post. If it's from a private account, open the post and try again.");
  }

  // ---------------------------------------------------------------- the menu item

  function closeXMenu(item) {
    const menu = item.closest('[role="menu"]');
    const esc = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    (document.activeElement || menu || document.body).dispatchEvent(new KeyboardEvent('keydown', esc));
    menu?.dispatchEvent(new KeyboardEvent('keydown', esc));
  }

  async function run(item) {
    const article = lastArticle?.isConnected ? lastArticle : null;
    const anchor = lastButton?.isConnected ? lastButton : null;
    closeXMenu(item);
    const ids = postIds(article);
    try {
      if (!ids.length) throw new Error("Couldn't tell which post this is. Open the post and try again.");
      const media = await mediaFor(ids);
      if (media.length === 1) {
        await downloadMedia(media[0]);
        toast(`Downloading ${media[0].gif ? 'GIF' : media[0].type === 'video' ? 'video' : 'photo'}…`);
      } else {
        openMenu(anchor, { media }, { label: `${media.length} items · tap to save` });
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  // Take over X's "Download video" (and our own item): X must not see these presses, or it
  // opens the Premium popup. Window capture listeners run before X's React handlers.
  const BLOCK = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click'];
  for (const type of BLOCK) {
    window.addEventListener(
      type,
      (e) => {
        const item = e.target?.closest?.('[role="menuitem"]');
        if (!isDownloadItem(item)) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (type === 'click') run(item);
      },
      { capture: true, passive: false }
    );
  }
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = e.target?.closest?.('[role="menuitem"]');
      if (!isDownloadItem(item)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      run(item);
    },
    true
  );

  // Share menus without a download item (photo posts, or X hid it): add ours, copied
  // from "Copy link" so it looks native.
  function decorateMenu(menu) {
    if (menu.hasAttribute('data-it-x-seen')) return;
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    if (!items.length) return; // still rendering
    menu.setAttribute('data-it-x-seen', '');
    if (!items.some((i) => SHARE_MENU_ITEM.test(itemText(i)))) return; // not the Share menu
    if (items.some(isDownloadItem)) return; // X's own item: clicks already go to us

    const ids = postIds(lastArticle?.isConnected ? lastArticle : null);
    const answer = ids.length ? askPage({ ids }) : null;
    const media = answer ? pickMedia(ids, answer.tweets) : [];
    if (!media.length) return;

    const model = items.find((i) => /^copy link/i.test(itemText(i))) || items[items.length - 1];
    const item = model.cloneNode(true);
    item.setAttribute(OURS, '');
    for (const n of [item, ...item.querySelectorAll('[id], [data-testid]')]) {
      n.removeAttribute('id');
      n.removeAttribute('data-testid');
    }
    const images = media.every((m) => m.type === 'image');
    const label = images ? (media.length > 1 ? 'Download images' : 'Download image') : 'Download media';
    const text = [...item.querySelectorAll('span')].reverse().find((s) => !s.childElementCount && s.textContent.trim());
    if (text) text.textContent = label;
    const svg = item.querySelector('svg');
    if (svg) {
      const size = Math.round(svg.getBoundingClientRect().width) || 18;
      svg.replaceWith(downloadIcon(size));
    }
    items[items.length - 1].after(item);
  }

  // X changes the page constantly: look for new menus at most once per frame.
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      for (const menu of document.querySelectorAll('[role="menu"]:not([data-it-x-seen])')) {
        try {
          decorateMenu(menu);
        } catch (err) {
          console.debug('[SaveKit] menu failed', err);
        }
      }
    });
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ---------------------------------------------------------------- toolbar-icon fallback

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'it-download-current') return;
    (async () => {
      const ids = postIds(null);
      if (!ids.length) throw new Error('Open a post first, or use Share → Download on a post.');
      const media = await mediaFor(ids);
      for (const m of media) await downloadMedia(m);
      toast(`Downloading ${media.length} file${media.length > 1 ? 's' : ''}…`);
    })().catch((err) => toast(err.message, true));
  });
})();
