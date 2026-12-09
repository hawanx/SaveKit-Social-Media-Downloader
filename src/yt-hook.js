// Runs in YouTube's own JS world (manifest "world": "MAIN").
//
// The player's API (document.getElementById('movie_player').getAvailableQualityData(),
// setPlaybackQualityRange(), getVideoData() …) only exists in the page's JS world, so the
// content script asks for it over DOM events. Used by the trimmer panel's quality menu.
(() => {
  'use strict';
  if (window.__savekitYtHook) return;
  Object.defineProperty(window, '__savekitYtHook', { value: true });

  const LABELS = {
    hd2160: '2160p (4K)',
    hd1440: '1440p',
    hd1080: '1080p',
    hd720: '720p',
    large: '480p',
    medium: '360p',
    small: '240p',
    tiny: '144p',
    auto: 'Auto',
  };

  function qualities(p) {
    const data = typeof p.getAvailableQualityData === 'function' ? p.getAvailableQualityData() : null;
    if (Array.isArray(data) && data.length) {
      return data
        .filter((d) => d && d.quality && d.isPlayable !== false)
        .map((d) => ({ q: d.quality, label: d.qualityLabel || LABELS[d.quality] || d.quality }));
    }
    const levels = typeof p.getAvailableQualityLevels === 'function' ? p.getAvailableQualityLevels() : [];
    return (levels || []).map((q) => ({ q, label: LABELS[q] || q }));
  }

  // Query (JSON string): { id, player?: "shorts-player", setQuality?: "hd1080" }
  // Answer: { id, ok, qualities: [{ q, label }], current, title, author, videoId }
  document.addEventListener('savekit-yt:query', (e) => {
    let q;
    try {
      q = JSON.parse(e.detail);
    } catch {
      return;
    }
    const out = { id: q.id, ok: false };
    try {
      const p = document.getElementById(q.player === 'shorts-player' ? 'shorts-player' : 'movie_player');
      if (p && typeof p.getPlayerState === 'function') {
        out.ok = true;
        if (q.setQuality) {
          if (typeof p.setPlaybackQualityRange === 'function') p.setPlaybackQualityRange(q.setQuality, q.setQuality);
          if (typeof p.setPlaybackQuality === 'function') p.setPlaybackQuality(q.setQuality);
        }
        out.qualities = qualities(p).filter((x) => x.q !== 'auto');
        out.current = typeof p.getPlaybackQuality === 'function' ? p.getPlaybackQuality() : null;
        const data = typeof p.getVideoData === 'function' ? p.getVideoData() || {} : {};
        out.title = data.title || null;
        out.author = data.author || null;
        out.videoId = data.video_id || null;
      }
    } catch (err) {
      out.error = String(err?.message || err);
    }
    document.dispatchEvent(new CustomEvent('savekit-yt:answer', { detail: JSON.stringify(out) }));
  });
})();
