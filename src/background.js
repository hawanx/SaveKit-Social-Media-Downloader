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

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'it-download') download(msg, sendResponse);
  else if (msg?.type === 'it-x-embed') xEmbed(msg, sendResponse);
  else return;
  return true; // keep the channel open for the async response
});

// YouTube: the trimmer panel talks to the SaveKit helper (native-host/, runs yt-dlp) through
// here. One port per panel: { cmd: "ping" | "download" | "cancel" | "reveal" } in, the
// helper's messages out. A download keeps running if the panel goes away.
const HELPER = 'com.savekit.ytdlp';
let job = null; // { native, panel }

function helperMissing(msg) {
  return /not found|not installed|forbidden|exited/i.test(msg || '') ? 'missing' : 'broken';
}

chrome.runtime.onConnect.addListener((panel) => {
  if (panel.name !== 'savekit-yt') return;
  if (job) job.panel = panel; // reattach to a running download
  panel.onDisconnect.addListener(() => {
    if (job?.panel === panel) job.panel = null;
  });
  panel.onMessage.addListener((msg) => {
    if (msg?.cmd === 'ping') {
      // Short-lived connection just to see whether the helper is installed.
      let native;
      try {
        native = chrome.runtime.connectNative(HELPER);
      } catch (err) {
        return panel.postMessage({ type: 'helper', ok: false, reason: helperMissing(err.message), message: err.message });
      }
      native.onMessage.addListener((m) => {
        panel.postMessage({ type: 'helper', ok: true, ...m, busy: !!job });
        native.disconnect();
      });
      native.onDisconnect.addListener(() => {
        const err = chrome.runtime.lastError?.message;
        if (err) panel.postMessage({ type: 'helper', ok: false, reason: helperMissing(err), message: err });
      });
      native.postMessage({ cmd: 'ping' });
    } else if (msg?.cmd === 'download') {
      if (job) return panel.postMessage({ type: 'error', message: 'A download is already running.' });
      let native;
      try {
        native = chrome.runtime.connectNative(HELPER);
      } catch (err) {
        return panel.postMessage({ type: 'error', message: err.message });
      }
      job = { native, panel };
      native.onMessage.addListener((m) => {
        job?.panel?.postMessage(m);
        if (m.type === 'done' || m.type === 'error') {
          native.disconnect();
          job = null;
        }
      });
      native.onDisconnect.addListener(() => {
        const err = chrome.runtime.lastError?.message;
        if (job?.native === native) {
          job.panel?.postMessage({ type: 'error', message: err || 'The SaveKit helper stopped.' });
          job = null;
        }
      });
      native.postMessage({ cmd: 'download', job: msg.job });
    } else if (msg?.cmd === 'cancel') {
      job?.native.postMessage({ cmd: 'cancel' });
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
  if (tab?.id == null) return;
  chrome.tabs.sendMessage(tab.id, { type: 'it-download-current' }).catch(() => {
    // Not a supported tab (no content script) — nothing to do.
  });
});
