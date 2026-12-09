// Service worker: performs the actual downloads. chrome.downloads fetches the
// CDN file directly, so there are no CORS problems and no blob juggling.

// Instagram, Facebook and X (video.twimg.com / pbs.twimg.com) media CDNs.
const ALLOWED_HOSTS = [/\.cdninstagram\.com$/, /\.fbcdn\.net$/, /(^|\.)instagram\.com$/, /(^|\.)twimg\.com$/];

function isAllowedUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && ALLOWED_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

function download(msg, sendResponse) {
  if (!isAllowedUrl(msg.url)) {
    sendResponse({ ok: false, error: 'Refusing to download from an unknown host' });
    return;
  }
  chrome.downloads
    .download({
      url: msg.url,
      filename: msg.filename,
      conflictAction: 'uniquify',
      saveAs: false,
    })
    .then((id) => sendResponse({ ok: true, id }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
}

// X: a post the page hasn't loaded → X's public embed API (what embedded posts on other
// sites use). Done here because that host doesn't allow x.com pages to read it (CORS).
function xEmbed(msg, sendResponse) {
  const id = String(msg.id || '');
  if (!/^\d{5,25}$/.test(id)) {
    sendResponse({ ok: false, error: 'bad post id' });
    return;
  }
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${token}`)
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`embed API ${res.status}`))))
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
}

// YouTube parts → clipscutter.com: open its cutter page for the video next to the YouTube tab and
// keep the pick for that tab until cc-content.js asks for it (once). It isn't put in the URL
// because a #hash there stops the page's Trim Now from loading the video.
const ccJobs = new Map(); // tab id → { start, end, kind, height }

function ccOpen(msg, sender) {
  const id = String(msg.id || '');
  const start = Number(msg.start);
  const end = Number(msg.end);
  if (!/^[\w-]{11}$/.test(id) || !(start >= 0 && end > start)) return;
  const pick = { start, end, kind: ['video', 'm4a', 'mp3'].includes(msg.kind) ? msg.kind : 'video', height: Math.max(0, Number(msg.height) || 0) };
  const from = sender.tab;
  chrome.tabs
    .create({ url: `https://www.clipscutter.com/cutter/${id}`, ...(from ? { index: from.index + 1, openerTabId: from.id } : {}) })
    .then((tab) => ccJobs.set(tab.id, pick))
    .catch(() => {});
}
chrome.tabs.onRemoved.addListener((tabId) => ccJobs.delete(tabId));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'it-cc-open') return void ccOpen(msg, sender);
  if (msg?.type === 'it-cc-job') {
    const pick = ccJobs.get(sender.tab?.id) || null;
    ccJobs.delete(sender.tab?.id);
    return void sendResponse(pick);
  }
  if (msg?.type === 'it-download') download(msg, sendResponse);
  else if (msg?.type === 'it-x-embed') xEmbed(msg, sendResponse);
  else return;
  return true; // keep the channel open for the async response
});

// YouTube: whole videos are downloaded by the SaveKit helper (native-host/, runs yt-dlp), in the
// background. The panel sends { type: "it-yt-download", job } and closes. Each download is its own
// helper process (an open native port also keeps this worker alive), so several can run at once.
// Progress goes to:
//  - the toolbar badge ("45%", or "2↓" for two downloads; "✓" / "!" when one ends),
//  - the tab that started it: { type: "it-yt-job", event: "progress" | "done" | "error", id, … }
//    (its Download button shows the percentage, a toast says when the file is saved),
//  - a panel reopened on that video: it connects ("savekit-yt" port) and sends
//    { cmd: "ping", id } | { cmd: "cancel", id } | { cmd: "reveal", file }.
const HELPER = 'com.savekit.ytdlp';
const jobs = new Map(); // video id → { native, tabId, percent, phase, panels: Set<port> }
const finished = new Map(); // video id → saved file (the last few), for a panel opened afterwards

function helperMissing(msg) {
  return /not found|not installed|forbidden|exited/i.test(msg || '') ? 'missing' : 'broken';
}

function setBadge(text, color) {
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  chrome.action.setBadgeText({ text }).catch(() => {});
}
function updateBadge() {
  if (!jobs.size) return;
  const [only] = jobs.values();
  setBadge(jobs.size > 1 ? `${jobs.size}↓` : `${Math.floor(only.percent || 0)}%`, '#3ea6ff');
}

const post = (port, m) => {
  try {
    port.postMessage(m);
  } catch {} // that panel closed meanwhile
};
// Its own type must not be replaced by the helper's ("progress" / "done" / "error").
const tellTab = (tabId, id, m) => tabId != null && chrome.tabs.sendMessage(tabId, { ...m, event: m.type, type: 'it-yt-job', id }).catch(() => {});

function startDownload(spec, tabId) {
  const id = String(spec?.id || '');
  const fail = (message) => tellTab(tabId, id, { type: 'error', message });
  if (!/^[\w-]{11}$/.test(id)) return fail('Bad video id.');
  if (jobs.has(id)) return fail('This video is already downloading.');
  let native;
  try {
    native = chrome.runtime.connectNative(HELPER);
  } catch (err) {
    return fail(err.message);
  }
  const job = { native, tabId, percent: 0, phase: 'Starting', panels: new Set() };
  jobs.set(id, job);
  finished.delete(id);
  updateBadge();
  tellTab(tabId, id, { type: 'progress', percent: 0, phase: 'Starting' });

  let lastShown = 0;
  const end = (m) => {
    if (jobs.get(id) !== job) return;
    jobs.delete(id);
    try {
      native.disconnect();
    } catch {}
    for (const p of job.panels) post(p, m);
    tellTab(tabId, id, m);
    if (m.type === 'done') {
      finished.set(id, m.file);
      while (finished.size > 20) finished.delete(finished.keys().next().value);
    }
    if (jobs.size) updateBadge();
    else if (m.type === 'done') setBadge('✓', '#2e7d32');
    else setBadge(m.message === 'Cancelled' ? '' : '!', '#d93025');
  };
  native.onMessage.addListener((m) => {
    if (m.type === 'progress') {
      job.percent = m.percent;
      job.phase = m.phase;
      for (const p of job.panels) post(p, m);
      if (Math.floor(m.percent) !== lastShown) {
        lastShown = Math.floor(m.percent);
        tellTab(tabId, id, { type: 'progress', percent: m.percent, phase: m.phase });
        updateBadge();
      }
    } else if (m.type === 'done' || m.type === 'error') end(m);
  });
  native.onDisconnect.addListener(() => end({ type: 'error', message: chrome.runtime.lastError?.message || 'The SaveKit helper stopped.' }));
  native.postMessage({ cmd: 'download', job: spec });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'it-yt-download') startDownload(msg.job, sender.tab?.id);
});

chrome.runtime.onConnect.addListener((panel) => {
  if (panel.name !== 'savekit-yt') return;
  panel.onDisconnect.addListener(() => {
    for (const job of jobs.values()) job.panels.delete(panel);
  });
  panel.onMessage.addListener((msg) => {
    if (msg?.cmd === 'ping') {
      // Is the helper installed? Plus this video's download, if one is running or just finished.
      const job = jobs.get(msg.id);
      job?.panels.add(panel);
      const state = { busy: !!job, percent: job?.percent ?? null, phase: job?.phase ?? null, saved: job ? null : finished.get(msg.id) || null };
      let native;
      try {
        native = chrome.runtime.connectNative(HELPER);
      } catch (err) {
        return post(panel, { ...state, type: 'helper', ok: false, reason: helperMissing(err.message), message: err.message });
      }
      native.onMessage.addListener((m) => {
        // The helper answers { type: "pong", ytdlp, ffmpeg }: its type must not replace ours.
        post(panel, { ...m, ...state, type: 'helper', ok: true });
        native.disconnect(); // our own disconnect doesn't fire onDisconnect below
      });
      native.onDisconnect.addListener(() => {
        // The helper went away without answering.
        const err = chrome.runtime.lastError?.message || 'The SaveKit helper stopped without answering.';
        post(panel, { ...state, type: 'helper', ok: false, reason: helperMissing(err), message: err });
      });
      native.postMessage({ cmd: 'ping' });
    } else if (msg?.cmd === 'cancel') {
      jobs.get(msg.id)?.native.postMessage({ cmd: 'cancel' });
    } else if (msg?.cmd === 'reveal') {
      try {
        const native = chrome.runtime.connectNative(HELPER);
        native.postMessage({ cmd: 'reveal', file: msg.file });
        setTimeout(() => native.disconnect(), 3000);
      } catch {}
    }
  });
});

// Fallback: clicking the toolbar icon downloads the post/reel/photo in the tab's URL
// (the Instagram, Facebook, X and Reddit content scripts all listen for this).
chrome.action.onClicked.addListener((tab) => {
  if (!jobs.size) chrome.action.setBadgeText({ text: '' }).catch(() => {}); // seen the ✓ / !
  if (tab?.id == null) return;
  chrome.tabs.sendMessage(tab.id, { type: 'it-download-current' }).catch(() => {
    // Not a supported tab (no content script) — nothing to do.
  });
});
