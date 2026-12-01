// SaveKit for YouTube (content script, isolated world).
//
// YouTube blocks plain downloads of its streams (signed links, proof-of-origin tokens),
// so the downloading is done by yt-dlp (https://github.com/yt-dlp/yt-dlp) on your computer:
//  - A "Download" pill goes next to Share under the video.
//  - It opens the trimmer: drag the two handles (or type times / use "Now"), pick
//    video or audio and the quality, optionally an exact (re-encoded) cut.
//  - "Download" sends the pick to the SaveKit helper (native-host/, a Chrome native-messaging
//    host) through background.js; the helper runs yt-dlp/ffmpeg and reports progress.
//    Files go straight into Downloads.
//  - Helper not installed yet: the same pick as a yt-dlp command to paste in PowerShell.
(() => {
  'use strict';
  const T = globalThis.SaveKit;
  if (!T) return;
  const { el, toast, downloadIcon } = T;

  const BTN = 'sk-yt-btn';
  const INSTALL = 'winget install yt-dlp.yt-dlp; winget install Gyan.FFmpeg';

  // ---------------------------------------------------------------- helpers

  const player = () => document.getElementById('movie_player');
  const mainVideo = () => document.querySelector('#movie_player video.html5-main-video') || document.querySelector('#movie_player video');
  const onWatchPage = () => location.pathname === '/watch';
  const videoId = () => new URLSearchParams(location.search).get('v');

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

  // For file names: 75 → "1m15s"
  const stamp = (t) => {
    const s = Math.round(t);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h ? `${h}h` : ''}${m}m${String(s % 60).padStart(2, '0')}s`;
  };

  const quote = (s) => `"${s}"`;

  /**
   * The yt-dlp command for a pick. Double quotes only (no $, no backticks), so the same line
   * works in PowerShell, cmd and bash.
   *   kind: 'video' | 'm4a' | 'mp3'   height: max height (e.g. 1080) or 0 for best   exact: re-encode at the cut points
   */
  function buildCommand({ id, start, end, duration, kind = 'video', height = 0, exact = false }) {
    const whole = start <= 0.05 && Math.abs(end - duration) <= 0.25;
    // --js-runtimes node: current yt-dlp needs a JS runtime for YouTube (Node is the common one).
    const args = ['yt-dlp', '--js-runtimes', 'node'];
    if (kind === 'video') {
      // Highest resolution up to `height`; H.264 + AAC preferred so the MP4 plays everywhere.
      args.push('-S', quote(`${height ? `res:${height},` : ''}vcodec:h264,acodec:aac`), '--merge-output-format', 'mp4');
    } else if (kind === 'm4a') {
      args.push('-f', quote('ba[ext=m4a]/ba'));
    } else {
      args.push('-f', quote('ba'), '-x', '--audio-format', 'mp3', '--audio-quality', '0');
    }
    if (!whole) {
      args.push('--download-sections', quote(`*${fmt(start)}-${fmt(end)}`));
      if (exact) args.push('--force-keyframes-at-cuts');
    }
    args.push('-P', quote('~/Downloads'), '-o', quote(`%(title)s${whole ? '' : ` [${stamp(start)}-${stamp(end)}]`}.%(ext)s`));
    args.push(quote(`https://www.youtube.com/watch?v=${id}`));
    return args.join(' ');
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
      document.dispatchEvent(new CustomEvent('savekit-yt:query', { detail: JSON.stringify({ id, ...query }) }));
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
      document.querySelector('ytd-watch-metadata h1')?.textContent.trim() ||
      document.title.replace(/\s*-\s*YouTube\s*$/, '')
    );
  }

  async function copy(text, okMessage) {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMessage);
      return true;
    } catch {
      toast("Couldn't copy automatically. Select the text and press Ctrl+C.", true);
      return false;
    }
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
    const exactWrap = el('label', 'sk-yt-check');
    const exact = el('input');
    exact.type = 'checkbox';
    exactWrap.title = 'Re-encodes around the cut points so the clip starts on the exact frame. Slower.';
    exactWrap.append(exact, el('span', null, 'Exact cut'));
    opts.append(kind, quality, exactWrap);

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

    // footer: copy the command instead, helper version
    const foot = el('div', 'sk-yt-foot');
    const copyBtn = el('button', 'sk-yt-textbtn', 'Copy command instead');
    copyBtn.type = 'button';
    const helperInfo = el('span', null, 'Checking the SaveKit helper…');
    foot.append(copyBtn, helperInfo);

    // shown when the helper isn't installed: setup steps + the command to paste meanwhile
    const setup = el('div', 'sk-yt-note');
    const cmd = el('textarea', 'sk-yt-cmd');
    cmd.readOnly = true;
    cmd.spellcheck = false;
    cmd.rows = 3;
    const install = el('button', 'sk-yt-code', INSTALL);
    install.type = 'button';
    install.title = 'Copy';
    setup.append(
      el('b', null, 'One-time setup for one-click downloads: '),
      el('span', null, 'open the SaveKit folder → native-host → double-click install.bat, then reload SaveKit in chrome://extensions. Needs yt-dlp + ffmpeg: '),
      install,
      el('div', 'sk-yt-gap', 'Until then: copy this command and paste it in PowerShell (saves to Downloads).'),
      cmd
    );

    root.append(head, sub, track, times, infoRow, opts, actions, status, foot, setup);
    status.hidden = true;
    reveal.hidden = true;
    setup.hidden = true;
    document.body.append(root);

    // ---- state → UI
    const pct = (t) => `${(t / duration) * 100}%`;
    function command() {
      return buildCommand({ id, start, end, duration, kind: kind.value, height: Number(quality.value), exact: exact.checked });
    }
    function render() {
      hs.style.left = pct(start);
      he.style.left = pct(end);
      sel.style.left = pct(start);
      sel.style.width = `${((end - start) / duration) * 100}%`;
      if (document.activeElement !== fs.input) fs.input.value = fmt(start);
      if (document.activeElement !== fe.input) fe.input.value = fmt(end);
      const isWhole = start <= 0.05 && Math.abs(end - duration) <= 0.25;
      info.textContent = `${isWhole ? 'Whole video' : 'Part'} · ${fmt(end - start)}`;
      quality.disabled = kind.value !== 'video';
      exactWrap.classList.toggle('sk-yt-off', isWhole);
      cmd.value = command();
      cmd.style.height = 'auto'; // grow to fit the whole command
      cmd.style.height = `${cmd.scrollHeight}px`;
    }
    const MIN = 0.5;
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
    for (const n of [kind, quality, exact]) n.addEventListener('change', render);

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

    // ---- the SaveKit helper (native-host/, runs yt-dlp) via the background worker
    let helper = 'checking'; // 'checking' | 'ready' | 'missing'
    let running = false;
    let savedFile = null;
    let port = null;
    try {
      port = chrome.runtime.connect({ name: 'savekit-yt' });
    } catch {
      helper = 'missing'; // extension reloaded: this tab's content script is orphaned
    }

    function setRunning(on) {
      running = on;
      for (const n of [fs.input, fe.input, fs.now, fe.now, kind, quality, exact, whole]) n.disabled = on;
      root.classList.toggle('sk-yt-busy', on);
      go.textContent = on ? 'Cancel' : helper === 'missing' ? 'Copy command' : 'Download';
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
    function helperIs(state, detail) {
      helper = state;
      setup.hidden = state !== 'missing';
      copyBtn.hidden = state === 'missing';
      helperInfo.textContent = detail;
      if (!running) go.textContent = state === 'missing' ? 'Copy command' : 'Download';
      go.disabled = state === 'checking';
      render(); // size the command box once it's visible
      place();
    }

    port?.onMessage.addListener((m) => {
      if (m.type === 'helper') {
        if (!m.ok) return helperIs('missing', '');
        if (!m.ytdlp) return helperIs('missing', ''), showStatus('The helper is installed but yt-dlp was not found. Run install.bat again.', { error: true });
        helperIs('ready', `yt-dlp ${m.ytdlp}${m.ffmpeg ? '' : ' · ffmpeg missing'}`);
        if (m.busy) {
          setRunning(true);
          showStatus('A download is running…', { percent: 0 });
        }
      } else if (m.type === 'progress') {
        if (!running) setRunning(true);
        const bits = [m.speed, m.eta && m.eta !== 'Unknown' ? `${m.eta} left` : ''].filter((x) => x && !/^N\/A/.test(x));
        showStatus(`${m.phase} ${Math.floor(m.percent)}%${bits.length ? ` · ${bits.join(' · ')}` : ''}`, { percent: m.percent });
      } else if (m.type === 'done') {
        setRunning(false);
        const name = String(m.file || '').split(/[\\/]/).pop();
        showStatus(`Saved ✓ ${name}`, { percent: 100, file: m.file });
        toast('Saved to Downloads.');
      } else if (m.type === 'error') {
        setRunning(false);
        const cancelled = m.message === 'Cancelled';
        showStatus(cancelled ? 'Cancelled.' : m.message, { error: !cancelled });
        if (!cancelled) toast(m.message, true);
      }
    });
    port?.onDisconnect.addListener(() => {
      port = null;
      if (running) showStatus('Lost the connection to SaveKit. Refresh the page.', { error: true });
    });
    if (port) port.postMessage({ cmd: 'ping' });
    else helperIs('missing', '');

    async function copyCommand() {
      render();
      if (!setup.hidden) {
        cmd.focus();
        cmd.select();
      }
      await copy(cmd.value, 'Command copied. Paste it in PowerShell or Terminal.');
    }

    go.addEventListener('click', () => {
      if (helper === 'missing') return copyCommand();
      if (running) return port?.postMessage({ cmd: 'cancel' });
      if (!port) return toast('SaveKit was updated. Refresh the page.', true);
      setRunning(true);
      showStatus('Starting yt-dlp…', { percent: 0 });
      port.postMessage({
        cmd: 'download',
        job: { id, start, end, duration, kind: kind.value, height: Number(quality.value), exact: exact.checked, title: videoTitle() },
      });
    });
    reveal.addEventListener('click', () => savedFile && port?.postMessage({ cmd: 'reveal', file: savedFile }));
    copyBtn.addEventListener('click', copyCommand);
    install.addEventListener('click', () => copy(INSTALL, 'Install command copied. Run it once in PowerShell.'));
    cmd.addEventListener('focus', () => cmd.select());

    // ---- placement: under the button (or above it when there's no room), scrolls with the page
    function place() {
      const r = (anchor || player() || document.body).getBoundingClientRect();
      const w = root.offsetWidth;
      const h = root.offsetHeight;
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

  function inject() {
    if (!onWatchPage()) {
      closePanel();
      return;
    }
    const row =
      document.querySelector('ytd-watch-metadata #top-level-buttons-computed') ||
      document.querySelector('#actions #top-level-buttons-computed');
    if (!row || row.querySelector(`.${BTN}`)) return;
    const share = row.querySelector('button[aria-label="Share"], button[aria-label^="Share "]');
    let slot = share;
    while (slot && slot.parentElement !== row) slot = slot.parentElement;
    if (slot) slot.after(makeButton());
    else row.append(makeButton());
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

  // ---------------------------------------------------------------- toolbar-icon fallback

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'it-download-current') return;
    if (!onWatchPage()) return toast('Open a video first.', true);
    openPanel(document.querySelector(`.${BTN}`));
  });
})();
