// SaveKit for YouTube (content script, isolated world).
//
// A "Download" pill goes next to Share under the video (on Shorts: a round button after Share in
// the column beside the Short). It opens the trimmer: drag the two
// handles (or type times / use "Now") and pick video or audio and the quality.
//  - Whole video: the SaveKit helper (native-host/, a Chrome native-messaging host, reached
//    through background.js) downloads it straight into Downloads and reports progress.
//  - A part (up to 10 minutes): clipscutter.com cuts it. Download asks background.js to open its
//    cutter page for this video; cc-content.js there fills in the times, starts the clip and
//    downloads it.
//    Without the helper, a whole video of up to 10 minutes goes the same way.
//  - A part longer than 10 minutes: a note says it can't be done (clipscutter's free limit).
(() => {
  'use strict';
  const T = globalThis.SaveKit;
  if (!T) return;
  const { el, toast, downloadIcon } = T;

  const BTN = 'sk-yt-btn';
  const TRIM_LIMIT = 600; // seconds: clipscutter's free plan cuts parts of up to 10 minutes

  // ---------------------------------------------------------------- helpers

  // Shorts play in their own player (#shorts-player); the page also keeps a hidden, empty
  // #movie_player around, so every lookup depends on which kind of page this is.
  const onShorts = () => location.pathname.startsWith('/shorts/');
  const onWatchPage = () => location.pathname === '/watch';
  const onVideoPage = () => onWatchPage() || onShorts();
  const playerId = () => (onShorts() ? 'shorts-player' : 'movie_player');
  const player = () => document.getElementById(playerId());
  const mainVideo = () => player()?.querySelector('video.html5-main-video') || player()?.querySelector('video') || null;
  const videoId = () => (onShorts() ? location.pathname.split('/')[2] || null : new URLSearchParams(location.search).get('v'));

  // 75 → "1:15", 3725.5 → "1:02:05.5"
  function fmt(t) {
    if (!Number.isFinite(t)) return '–';
    const tenths = Math.round(t * 10) / 10;
    const h = Math.floor(tenths / 3600);
    const m = Math.floor((tenths % 3600) / 60);
    const s = Math.round((tenths % 60) * 10) / 10;
    const ss = (s < 10 ? '0' : '') + (Number.isInteger(s) ? String(s) : s.toFixed(1));
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  // "1:02:05.5" / "1:15" / "75" → seconds, or null
  function parseTime(text) {
    const parts = String(text).trim().split(':');
    if (!parts.length || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p.trim()))) return null;
    return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
  }

  // hd1080 → 1080 (the player API's quality names)
  const HEIGHTS = { hd4320: 4320, hd2880: 2880, hd2160: 2160, hd1440: 1440, hd1080: 1080, hd720: 720, large: 480, medium: 360, small: 240, tiny: 144 };

  let queryId = 0;
  function askPage(query = {}) {
    const id = `${Date.now()}-${++queryId}`;
    let answer = null;
    const onAnswer = (e) => {
      try {
        const data = JSON.parse(e.detail);
        if (data?.id === id) answer = data;
      } catch {}
    };
    document.addEventListener('savekit-yt:answer', onAnswer);
    try {
      document.dispatchEvent(new CustomEvent('savekit-yt:query', { detail: JSON.stringify({ id, player: playerId(), ...query }) }));
    } finally {
      document.removeEventListener('savekit-yt:answer', onAnswer);
    }
    return answer;
  }

  // Heights this video has, from the player (fallback: the usual list).
  function heightsAvailable() {
    const list = (askPage()?.qualities || []).map((q) => HEIGHTS[q.q]).filter(Boolean);
    return list.length ? [...new Set(list)].sort((a, b) => b - a) : [2160, 1440, 1080, 720, 480, 360];
  }

  function videoTitle() {
    return (
      askPage()?.title ||
      (onWatchPage() && document.querySelector('ytd-watch-metadata h1')?.textContent.trim()) ||
      document.title.replace(/\s*-\s*YouTube\s*$/, '')
    );
  }

  function seekTo(video, t) {
    return new Promise((resolve) => {
      if (Math.abs(video.currentTime - t) < 0.05) return resolve();
      const done = () => {
        video.removeEventListener('seeked', done);
        resolve();
      };
      video.addEventListener('seeked', done);
      video.currentTime = t;
      setTimeout(done, 4000);
    });
  }

  // ---------------------------------------------------------------- the trimmer panel

  let panel = null;

  function closePanel() {
    panel?.cleanup();
    panel = null;
  }

  function openPanel(anchor) {
    if (panel) return closePanel();
    const video = mainVideo();
    const id = videoId();
    if (!video || !id) return toast("Couldn't find the video player.", true);
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) {
      return toast(duration === Infinity ? "Live streams can't be trimmed. Try again after the stream ends." : 'Wait for the video to load, then try again.', true);
    }
    let start = 0;
    let end = duration;

    const root = el('div', 'sk-yt-panel');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Download this video');

    // header
    const head = el('div', 'sk-yt-head');
    const close = el('button', 'sk-yt-x', '×');
    close.type = 'button';
    close.title = 'Close';
    head.append(el('div', 'sk-yt-h', 'Download'), close);
    const sub = el('div', 'sk-yt-sub', videoTitle());

    // timeline
    const track = el('div', 'sk-yt-track');
    const sel = el('div', 'sk-yt-sel');
    const hs = el('div', 'sk-yt-handle sk-yt-hs');
    const he = el('div', 'sk-yt-handle sk-yt-he');
    const playhead = el('div', 'sk-yt-playhead');
    hs.title = 'Drag: start';
    he.title = 'Drag: end';
    track.append(sel, playhead, hs, he);

    // start / end fields
    const field = (label) => {
      const wrap = el('label', 'sk-yt-field');
      const input = el('input');
      input.type = 'text';
      input.spellcheck = false;
      input.inputMode = 'decimal';
      const now = el('button', 'sk-yt-now', 'Now');
      now.type = 'button';
      now.title = 'Use the current playback time';
      wrap.append(el('span', 'sk-yt-label', label), input, now);
      return { wrap, input, now };
    };
    const fs = field('Start');
    const fe = field('End');
    const times = el('div', 'sk-yt-times');
    times.append(fs.wrap, fe.wrap);
    const info = el('div', 'sk-yt-info');
    const whole = el('button', 'sk-yt-link', 'Whole video');
    whole.type = 'button';
    const infoRow = el('div', 'sk-yt-inforow');
    infoRow.append(info, whole);

    // options
    const opts = el('div', 'sk-yt-opts');
    const kind = el('select', 'sk-yt-select');
    for (const [v, t] of [['video', 'Video (MP4)'], ['m4a', 'Audio (M4A)'], ['mp3', 'Audio (MP3)']]) {
      const o = el('option', null, t);
      o.value = v;
      kind.append(o);
    }
    const quality = el('select', 'sk-yt-select');
    quality.title = 'Highest quality to download';
    const heights = heightsAvailable();
    const best = el('option', null, 'Best');
    best.value = '0';
    quality.append(best);
    for (const h of heights) {
      const o = el('option', null, h >= 2160 ? `${h}p (4K${h > 2160 ? '+' : ''})` : `${h}p`);
      o.value = String(h);
      quality.append(o);
    }
    quality.value = heights.includes(1080) ? '1080' : '0';
    opts.append(kind, quality);

    // what Download does with this pick, or why it can't
    const note = el('div', 'sk-yt-note');

    // actions
    const actions = el('div', 'sk-yt-actions');
    const preview = el('button', 'sk-yt-ghost', '▶ Preview');
    preview.type = 'button';
    const go = el('button', 'sk-yt-primary', 'Download');
    go.type = 'button';
    actions.append(preview, go);

    // progress / result
    const status = el('div', 'sk-yt-status');
    const barWrap = el('div', 'sk-yt-progress');
    const bar = el('div', 'sk-yt-bar');
    barWrap.append(bar);
    const statusText = el('div', 'sk-yt-status-text');
    const reveal = el('button', 'sk-yt-link', 'Show in folder');
    reveal.type = 'button';
    const statusRow = el('div', 'sk-yt-inforow');
    statusRow.append(statusText, reveal);
    status.append(barWrap, statusRow);

    root.append(head, sub, track, times, infoRow, opts, note, actions, status);
    status.hidden = true;
    reveal.hidden = true;
    document.body.append(root);

    // ---- the SaveKit helper (native-host/) via the background worker: whole videos
    let helper = 'checking'; // 'checking' | 'ready' | 'missing' | 'stale' (extension reloaded: refresh the page)
    let running = false;
    let savedFile = null;
    let port = null;
    try {
      port = chrome.runtime.connect({ name: 'savekit-yt' });
    } catch {
      helper = 'stale'; // this tab's content script is orphaned
    }

    // How Download handles the current pick: { via: 'helper' | 'clipscutter' | null, text | error }
    function plan() {
      const isWhole = start <= 0.05 && Math.abs(end - duration) <= 0.25;
      const length = end - start;
      if (isWhole && helper === 'ready') return { via: 'helper', text: 'Downloads the whole video in the background, straight into your Downloads folder.' };
      if (isWhole && helper === 'checking') return { via: null, text: 'Checking the SaveKit helper…' };
      if (length > TRIM_LIMIT) {
        if (!isWhole) return { via: null, error: `Can't trim more than 10 minutes. This part is ${fmt(length)}, so make it shorter.` };
        return {
          via: null,
          error:
            helper === 'stale'
              ? 'SaveKit was updated. Refresh the page to download the whole video.'
              : "Whole videos longer than 10 minutes download through the SaveKit helper, which isn't set up on this computer (see SaveKit's README).",
        };
      }
      return { via: 'clipscutter', text: 'Opens clipscutter.com in a new tab, fills in the times there and downloads the clip when it is ready.' };
    }

    // ---- state → UI
    const pct = (t) => `${(t / duration) * 100}%`;
    function render() {
      hs.style.left = pct(start);
      he.style.left = pct(end);
      sel.style.left = pct(start);
      sel.style.width = `${((end - start) / duration) * 100}%`;
      if (document.activeElement !== fs.input) fs.input.value = fmt(start);
      if (document.activeElement !== fe.input) fe.input.value = fmt(end);
      const isWhole = start <= 0.05 && Math.abs(end - duration) <= 0.25;
      info.textContent = `${isWhole ? 'Whole video' : 'Part'} · ${fmt(end - start)}`;
      quality.disabled = running || kind.value !== 'video';
      const p = plan();
      note.textContent = p.error || p.text;
      note.classList.toggle('sk-yt-error', !!p.error);
      note.hidden = !note.textContent;
      if (!running) go.disabled = !p.via;
    }
    const MIN = 1; // clipscutter won't cut less than a second
    const setStart = (t) => ((start = Math.min(Math.max(0, t), end - MIN)), render());
    const setEnd = (t) => ((end = Math.max(Math.min(duration, t), start + MIN)), render());

    // ---- dragging (handles move start/end and show that frame; the track itself seeks)
    const timeAt = (clientX) => {
      const r = track.getBoundingClientRect();
      return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * duration;
    };
    function drag(handle, apply) {
      handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handle.setPointerCapture(e.pointerId);
        video.pause();
        const move = (ev) => {
          apply(timeAt(ev.clientX));
          video.currentTime = handle === hs ? start : end;
        };
        const up = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });
    }
    drag(hs, setStart);
    drag(he, setEnd);
    track.addEventListener('pointerdown', (e) => {
      if (e.target === track) video.currentTime = timeAt(e.clientX);
    });

    // ---- fields + options
    const onField = (input, apply) => () => {
      const t = parseTime(input.value);
      if (t == null) return render();
      apply(t);
    };
    fs.input.addEventListener('change', onField(fs.input, setStart));
    fe.input.addEventListener('change', onField(fe.input, setEnd));
    fs.now.addEventListener('click', () => setStart(video.currentTime));
    fe.now.addEventListener('click', () => setEnd(video.currentTime));
    whole.addEventListener('click', () => {
      start = 0;
      end = duration;
      render();
    });
    for (const n of [kind, quality]) n.addEventListener('change', render);

    // ---- preview: play the part once
    let previewStop = null;
    preview.addEventListener('click', async () => {
      previewStop?.();
      await seekTo(video, start);
      video.play().catch(() => {});
      const check = () => {
        if (video.currentTime >= end - 0.05) {
          video.pause();
          previewStop?.();
        }
      };
      video.addEventListener('timeupdate', check);
      previewStop = () => {
        video.removeEventListener('timeupdate', check);
        previewStop = null;
      };
    });

    // ---- running a whole-video download through the helper
    function setRunning(on) {
      running = on;
      for (const n of [fs.input, fe.input, fs.now, fe.now, kind, whole]) n.disabled = on;
      root.classList.toggle('sk-yt-busy', on);
      go.textContent = on ? 'Cancel' : 'Download';
      go.disabled = false;
      render();
    }
    function showStatus(text, { percent = null, error = false, file = null } = {}) {
      status.hidden = false;
      statusText.textContent = text;
      statusText.classList.toggle('sk-yt-error', error);
      barWrap.hidden = percent == null;
      if (percent != null) bar.style.width = `${Math.max(2, Math.min(100, percent))}%`;
      savedFile = file;
      reveal.hidden = !file;
    }
    function helperIs(state) {
      helper = state;
      render();
      place();
    }

    // This panel only shows a download of this video that's already running in the background
    // (or just finished); the tab-wide listener below toasts when it ends.
    port?.onMessage.addListener((m) => {
      if (m.type === 'helper') {
        helperIs(m.ok && m.ytdlp ? 'ready' : 'missing');
        if (m.busy) {
          setRunning(true);
          showStatus(`${m.phase || 'Downloading'} ${Math.floor(m.percent || 0)}%`, { percent: m.percent || 0 });
        } else if (m.saved) {
          showStatus(`Saved ✓ ${String(m.saved).split(/[\\/]/).pop()}`, { percent: 100, file: m.saved });
        }
      } else if (m.type === 'progress') {
        if (!running) setRunning(true);
        const bits = [m.speed, m.eta && m.eta !== 'Unknown' ? `${m.eta} left` : ''].filter((x) => x && !/^N\/A/.test(x));
        showStatus(`${m.phase} ${Math.floor(m.percent)}%${bits.length ? ` · ${bits.join(' · ')}` : ''}`, { percent: m.percent });
      } else if (m.type === 'done') {
        setRunning(false);
        showStatus(`Saved ✓ ${String(m.file || '').split(/[\\/]/).pop()}`, { percent: 100, file: m.file });
      } else if (m.type === 'error') {
        setRunning(false);
        const cancelled = m.message === 'Cancelled';
        showStatus(cancelled ? 'Cancelled.' : m.message, { error: !cancelled });
      }
    });
    port?.onDisconnect.addListener(() => {
      port = null;
    });
    port?.postMessage({ cmd: 'ping', id });
    // No answer at all (shouldn't happen): don't leave Download disabled with no reason given.
    const pingTimer = setTimeout(() => helper === 'checking' && helperIs('missing'), 20000);

    // ---- a part: clipscutter.com does the cutting. background.js opens its tab and hands the
    // pick to cc-content.js there.
    function openClipscutter() {
      const tenth = (t) => Math.floor(t * 10) / 10; // never past the video's end
      try {
        chrome.runtime.sendMessage({ type: 'it-cc-open', id, start: tenth(start), end: tenth(end), kind: kind.value, height: Number(quality.value) });
      } catch {
        return toast('SaveKit was updated. Refresh the page.', true);
      }
      showStatus('Opened clipscutter.com in a new tab. SaveKit starts the clip there and downloads it when it is ready.');
    }

    go.addEventListener('click', () => {
      if (running) return port?.postMessage({ cmd: 'cancel', id });
      const p = plan();
      if (p.via === 'clipscutter') return openClipscutter();
      if (p.via !== 'helper') return;
      // Whole video: it downloads in the background; the panel gets out of the way.
      try {
        chrome.runtime.sendMessage({
          type: 'it-yt-download',
          job: { id, start: 0, end: duration, duration, kind: kind.value, height: Number(quality.value), exact: false, title: videoTitle() },
        });
      } catch {
        return toast('SaveKit was updated. Refresh the page.', true);
      }
      toast("Downloading in the background. The Download button and SaveKit's icon show how far it is.");
      closePanel();
    });
    reveal.addEventListener('click', () => savedFile && port?.postMessage({ cmd: 'reveal', file: savedFile }));

    // ---- placement: under the button (or above it when there's no room), scrolls with the page.
    // Shorts: beside the button column, bottom-aligned with the button.
    function place() {
      const r = (anchor || player() || document.body).getBoundingClientRect();
      const w = root.offsetWidth;
      const h = root.offsetHeight;
      if (anchor?.classList.contains(SHORTS_BTN)) {
        // right of the buttons; else left of the Short; else over the Short, next to the buttons
        const pr = player()?.getBoundingClientRect();
        let left = r.right + 12;
        if (left + w > innerWidth - 8) left = pr && pr.left - w - 12 >= 8 ? pr.left - w - 12 : Math.max(8, r.left - w - 12);
        const top = Math.max(8, Math.min(r.bottom - h, innerHeight - h - 8));
        root.style.top = `${top + scrollY}px`;
        root.style.left = `${left + scrollX}px`;
        return;
      }
      let top = r.bottom + 8;
      if (top + h > innerHeight - 8 && r.top - h - 8 > 8) top = r.top - h - 8;
      const left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8));
      root.style.top = `${top + scrollY}px`;
      root.style.left = `${left + scrollX}px`;
    }
    render();
    place();

    // ---- live updates + closing
    const onTime = () => (playhead.style.left = pct(video.currentTime));
    video.addEventListener('timeupdate', onTime);
    onTime();
    // YouTube's keyboard shortcuts (k, j, l, arrows…) must not fire while typing here.
    const stopKeys = (e) => e.stopPropagation();
    for (const t of ['keydown', 'keypress', 'keyup']) root.addEventListener(t, stopKeys);
    const onKey = (e) => e.key === 'Escape' && closePanel();
    const onDocDown = (e) => {
      if (!root.contains(e.target) && !anchor?.contains(e.target) && !player()?.contains(e.target)) closePanel();
    };
    close.addEventListener('click', closePanel);
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => document.addEventListener('pointerdown', onDocDown, true), 0);
    window.addEventListener('resize', place);

    panel = {
      cleanup() {
        clearTimeout(pingTimer);
        port?.disconnect(); // a running download keeps going in the helper
        previewStop?.();
        video.removeEventListener('timeupdate', onTime);
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('pointerdown', onDocDown, true);
        window.removeEventListener('resize', place);
        root.remove();
      },
    };
  }

  // ---------------------------------------------------------------- the "Download" pill next to Share

  function makeButton() {
    const b = el('button', BTN);
    b.type = 'button';
    b.title = 'SaveKit: download this video, or pick a part of it';
    b.append(downloadIcon(24, 2), el('span', null, 'Download'));
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPanel(b);
    });
    return b;
  }

  // Shorts: a round button with "Download" under it, in the column next to the Short
  // (like / comments / save / share / remix), right after Share.
  const SHORTS_BTN = 'sk-yt-sbtn';
  function makeShortsButton() {
    const b = el('button', SHORTS_BTN);
    b.type = 'button';
    b.title = 'SaveKit: download this Short';
    const circle = el('span', 'sk-yt-sbtn-circle');
    circle.append(downloadIcon(24, 2));
    b.append(circle, el('span', 'sk-yt-sbtn-label', 'Download'));
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPanel(b);
    });
    return b;
  }

  // The button for the video on screen (Shorts keep a few neighbouring Shorts in the page too).
  function currentButton() {
    if (!onShorts()) return document.querySelector(`.${BTN}`);
    const off = (b) => {
      const r = b.getBoundingClientRect();
      return r.height ? Math.abs((r.top + r.bottom) / 2 - innerHeight / 2) : Infinity;
    };
    return [...document.querySelectorAll(`.${SHORTS_BTN}`)].sort((a, b) => off(a) - off(b))[0] || null;
  }

  // Background downloads this tab started: video id → percent. The button shows the current
  // video's ("Download 45%", or "45%" under the round Shorts button).
  const downloading = new Map();
  function showOnButton() {
    const p = downloading.get(videoId());
    for (const label of document.querySelectorAll(`.${BTN} span, .${SHORTS_BTN} .sk-yt-sbtn-label`)) {
      const short = label.classList.contains('sk-yt-sbtn-label');
      const text = p == null ? 'Download' : short ? `${Math.floor(p)}%` : `Download ${Math.floor(p)}%`;
      if (label.textContent !== text) label.textContent = text;
    }
  }

  function injectWatch() {
    const row =
      document.querySelector('ytd-watch-metadata #top-level-buttons-computed') ||
      document.querySelector('#actions #top-level-buttons-computed');
    if (row && !row.querySelector(`.${BTN}`)) {
      const share = row.querySelector('button[aria-label="Share"], button[aria-label^="Share "]');
      let slot = share;
      while (slot && slot.parentElement !== row) slot = slot.parentElement;
      if (slot) slot.after(makeButton());
      else row.append(makeButton());
    }
  }

  function injectShorts() {
    // Current layout: reel-action-bar-view-model; older one: #actions in ytd-reel-player-overlay-renderer.
    const bars = document.querySelectorAll('ytd-shorts reel-action-bar-view-model, ytd-shorts ytd-reel-player-overlay-renderer #actions');
    for (const bar of bars) {
      if (bar.querySelector(`.${SHORTS_BTN}`)) continue;
      const share = [...bar.querySelectorAll('button[aria-label]')].find((b) => /^share\b/i.test(b.getAttribute('aria-label')));
      let slot = share;
      while (slot && slot.parentElement !== bar) slot = slot.parentElement;
      if (slot) slot.after(makeShortsButton());
      else bar.append(makeShortsButton());
    }
  }

  function inject() {
    if (!onVideoPage()) {
      closePanel();
      return;
    }
    if (onShorts()) injectShorts();
    else injectWatch();
    showOnButton();
  }

  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      inject();
    }, 300);
  }).observe(document.documentElement, { childList: true, subtree: true });
  // A new video (YouTube navigates without reloading): drop the old panel.
  document.addEventListener('yt-navigate-start', closePanel);
  document.addEventListener('yt-navigate-finish', inject);
  inject();

  // ---------------------------------------------------------------- background downloads + toolbar icon

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'it-yt-job') {
      if (msg.event === 'progress') downloading.set(msg.id, msg.percent || 0);
      else {
        downloading.delete(msg.id);
        const cancelled = msg.message === 'Cancelled';
        if (msg.event === 'done') toast(`Saved ✓ ${String(msg.file || '').split(/[\\/]/).pop()}`);
        else toast(cancelled ? 'Download cancelled.' : `Download failed: ${msg.message}`, !cancelled);
      }
      return showOnButton();
    }
    // Toolbar icon: open the panel for this video.
    if (msg?.type !== 'it-download-current') return;
    if (!onVideoPage()) return toast('Open a video or a Short first.', true);
    openPanel(currentButton());
  });
})();
