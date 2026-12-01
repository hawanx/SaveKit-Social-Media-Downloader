// SaveKit for Reddit (content script, isolated world).
//
// Video posts get a Download button next to Share. Reddit-hosted videos (v.redd.it) are
// DASH: a manifest plus separate video and audio files, with no single MP4 that has sound.
//  1. Read v.redd.it/<id>/DASHPlaylist.mpd and pick the highest-bandwidth video and audio.
//  2. Fetch both straight from v.redd.it (it lets reddit.com pages read them), with the
//     progress on the button.
//  3. reddit-mux.js joins them into one MP4 without re-encoding, and the file is saved
//     straight into Downloads as "<post title>.mp4".
(() => {
  'use strict';
  const T = globalThis.SaveKit;
  const mux = globalThis.SaveKitMux;
  if (!T || !mux) return;
  const { toast } = T;

  const SCAN_DEBOUNCE_MS = 300;
  const ERROR_RESET_MS = 3000;
  const FILENAME_CHAR_LIMIT = 80;
  const VIDEO_ID_REGEX = /v\.redd\.it\/([a-z0-9]+)/i;
  const POST_ID_REGEX = /\/comments\/([a-z0-9]+)/i;
  const LABEL = 'Download';

  const ICON =
    '<svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">' +
    '<path d="M10 13.4 5.3 8.7l1.2-1.2 2.6 2.6V2h1.8v8.1l2.6-2.6 1.2 1.2L10 13.4ZM3 16.2h14V18H3v-1.8Z"/></svg>';

  // Looks like Reddit's own Share button (its theme variables, so dark/light both match).
  const STYLES = `
    .it-rd-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 32px;
      margin-left: 12px; /* the gap between Reddit's other buttons (the row's own gap doesn't reach us) */
      padding: 0 12px;
      border: none;
      border-radius: 999px;
      background: var(--color-button-secondary-background, #1a282d);
      color: var(--color-button-secondary-text, #fff);
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      line-height: 16px;
      cursor: pointer;
      white-space: nowrap;
    }
    .it-rd-btn:hover { background: var(--color-button-secondary-background-hovered, #223237); }
    .it-rd-btn:disabled { cursor: default; opacity: 0.7; }
  `;

  const buttons = new WeakMap(); // post element → its button (so it isn't injected twice)

  function getVideoId(post) {
    const source = post.getAttribute('content-href') || '';
    const playerSrc = post.querySelector('shreddit-player-2, shreddit-player')?.getAttribute('src') || '';
    return (source.match(VIDEO_ID_REGEX) || playerSrc.match(VIDEO_ID_REGEX))?.[1] || null;
  }

  function findShareButton(post) {
    for (const root of [post.shadowRoot, post]) {
      if (!root) continue;
      const share =
        root.querySelector('shreddit-post-share-button') ||
        [...root.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Share');
      if (share) return share;
    }
    return null;
  }

  // ---------------------------------------------------------------- downloading

  function pickBest(representations) {
    return representations.sort((a, b) => b.bandwidth - a.bandwidth)[0];
  }

  function parseManifest(mpd) {
    const representations = [...mpd.matchAll(/<Representation([^>]*)>[\s\S]*?<BaseURL>([^<]+)/g)].map(
      ([, attrs, file]) => ({
        attrs,
        file,
        bandwidth: Number(attrs.match(/bandwidth="(\d+)"/)?.[1] || 0),
      })
    );

    return {
      video: pickBest(representations.filter(({ attrs }) => /\bheight="/.test(attrs))),
      audio: pickBest(
        representations.filter(({ attrs, file }) => /audioSamplingRate="/.test(attrs) || /audio/i.test(file))
      ),
    };
  }

  async function readBody(response, onBytes) {
    const chunks = [];
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      onBytes(value.length);
    }

    const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    let pos = 0;
    for (const chunk of chunks) {
      out.set(chunk, pos);
      pos += chunk.length;
    }
    return out;
  }

  async function downloadTracks(baseUrl, manifest, onPercent) {
    const tracks = [manifest.video, manifest.audio].filter(Boolean);
    const responses = await Promise.all(
      tracks.map(async ({ file }) => {
        const response = await fetch(`${baseUrl}/${file}`);
        if (!response.ok) throw new Error(`${file} → HTTP ${response.status}`);
        return response;
      })
    );

    const total = responses.reduce((sum, response) => sum + Number(response.headers.get('content-length')), 0);
    let received = 0;
    const onBytes = (n) => {
      received += n;
      if (total) onPercent(Math.min(99, Math.round((received / total) * 100))); // 100% = the file is saved
    };
    return Promise.all(responses.map((response) => readBody(response, onBytes)));
  }

  // The merged file only exists in this tab (a Blob), so it's saved with a plain <a download>.
  // It lands in Downloads like every other SaveKit file.
  function saveFile(parts, filename) {
    const url = URL.createObjectURL(new Blob(parts, { type: 'video/mp4' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function buildFilename(post, videoId) {
    const title = (post.getAttribute('post-title') || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim();
    // Array.from so an emoji is never cut in half.
    return `${Array.from(title).slice(0, FILENAME_CHAR_LIMIT).join('').trim() || `reddit_${videoId}`}.mp4`;
  }

  // `button` is null for the toolbar-icon fallback on a post with no button.
  async function downloadVideo(post, videoId, button) {
    const setLabel = (text) => {
      if (button) button.lastElementChild.textContent = text;
    };

    if (button) button.disabled = true;
    setLabel('0%');

    try {
      const baseUrl = `https://v.redd.it/${videoId}`;
      const response = await fetch(`${baseUrl}/DASHPlaylist.mpd`);
      if (!response.ok) throw new Error(`Manifest → HTTP ${response.status}`);

      const manifest = parseManifest(await response.text());
      if (!manifest.video) throw new Error('No video track in the manifest');

      const [video, audio] = await downloadTracks(baseUrl, manifest, (percent) => setLabel(`${percent}%`));

      // No audio (GIF-style video): nothing to merge.
      saveFile(audio ? mux.mergeVideoAudio(video, audio) : [video], buildFilename(post, videoId));
      setLabel(LABEL);
      if (button) {
        button.title = '';
        button.disabled = false;
      }
    } catch (err) {
      console.error('[SaveKit] Reddit video download failed:', err);
      toast(`Couldn't download this video: ${err.message}`, true);
      if (!button) return;
      setLabel('Failed');
      button.title = err.message;
      setTimeout(() => {
        setLabel(LABEL);
        button.disabled = false;
      }, ERROR_RESET_MS);
    }
  }

  // ---------------------------------------------------------------- the button

  // Share can sit inside a shadow DOM, which the page's CSS doesn't reach.
  function ensureStyles(root) {
    if (root.querySelector('style[data-it-rd]')) return;
    const style = document.createElement('style');
    style.dataset.itRd = 'true';
    style.textContent = STYLES;
    (root.head || root).appendChild(style);
  }

  function createButton(post, videoId, share) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'it-rd-btn';
    button.title = 'Download video (SaveKit)';
    button.innerHTML = `${ICON}<span>${LABEL}</span>`;

    // If Share is in a slot, the button must be in the same slot, or it isn't shown at all.
    if (share.slot) button.slot = share.slot;

    button.addEventListener('click', (event) => {
      // In the feed, a click on the post card opens the post.
      event.preventDefault();
      event.stopPropagation();
      downloadVideo(post, videoId, button);
    });
    return button;
  }

  function scanPosts() {
    for (const post of document.querySelectorAll('shreddit-post')) {
      if (buttons.get(post)?.isConnected) continue;

      const videoId = getVideoId(post);
      if (!videoId) continue;

      const share = findShareButton(post);
      if (!share) continue;

      ensureStyles(share.getRootNode());
      const button = createButton(post, videoId, share);
      share.after(button);
      buttons.set(post, button);
    }
  }

  let scanTimer = null;
  new MutationObserver(() => {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanPosts();
    }, SCAN_DEBOUNCE_MS);
  }).observe(document.body, { childList: true, subtree: true });

  scanPosts();

  // ---------------------------------------------------------------- toolbar-icon fallback

  // The post a /r/<sub>/comments/<id>/… page is about.
  function currentPost() {
    const id = location.pathname.match(POST_ID_REGEX)?.[1];
    if (!id) return null;
    const posts = [...document.querySelectorAll('shreddit-post')];
    return (
      posts.find((p) => p.id === `t3_${id}` || (p.getAttribute('permalink') || '').includes(`/comments/${id}/`)) ||
      (posts.length === 1 ? posts[0] : null)
    );
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'it-download-current') return;
    const post = currentPost();
    const videoId = post && getVideoId(post);
    if (!videoId) {
      toast('Open a Reddit video post first, or use the Download button next to Share.', true);
      return;
    }
    const button = buttons.get(post);
    if (button?.isConnected) {
      if (!button.disabled) downloadVideo(post, videoId, button);
      return;
    }
    toast('Downloading video…');
    downloadVideo(post, videoId, null);
  });
})();
