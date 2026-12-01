// Shared by the Instagram and Facebook content scripts (they run in the same isolated
// world): the download button, toast, picker, and the hand-off to the background worker.
(() => {
  'use strict';
  if (globalThis.SaveKit) return;

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  }

  function downloadIcon(size, strokeWidth = 2) {
    const svg = svgEl('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': String(strokeWidth),
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    });
    svg.append(
      svgEl('path', { d: 'M12 3v12' }),
      svgEl('path', { d: 'M7 10.5l5 5 5-5' }),
      svgEl('path', { d: 'M3.5 16v2.5A2.5 2.5 0 0 0 6 21h12a2.5 2.5 0 0 0 2.5-2.5V16' })
    );
    return svg;
  }

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
  }

  function isDarkTheme() {
    const cl = document.documentElement.classList;
    if (cl.contains('__fb-dark-mode')) return true;
    if (cl.contains('__fb-light-mode')) return false;
    const nums = (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3 || nums[3] === 0) return matchMedia('(prefers-color-scheme: dark)').matches;
    return 0.299 * nums[0] + 0.587 * nums[1] + 0.114 * nums[2] < 128;
  }

  const safeName = (s) => String(s).replace(/[^\w.-]/g, '_');

  // A short text-only element such as "1.3K", "169" or "1,204" (no icon inside).
  function isCountLabel(node) {
    if (!node || node.classList.contains('it-dl-btn') || node.querySelector('svg, img, video, i')) return false;
    const text = node.textContent.trim();
    return text.length > 0 && text.length <= 12;
  }

  // ---------------------------------------------------------------- toast

  let toastTimer;
  function toast(message, isError = false) {
    let t = document.querySelector('.it-toast');
    if (!t) {
      t = el('div', 'it-toast');
      document.body.append(t);
    }
    t.textContent = message;
    t.classList.toggle('it-error', isError);
    t.classList.add('it-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('it-show'), isError ? 5000 : 2500);
  }

  // ---------------------------------------------------------------- button

  function createButton({ size = 24, color, title, onClick, strokeWidth }) {
    const btn = el('button', 'it-dl-btn');
    btn.type = 'button';
    btn.title = title || 'Download (SaveKit)';
    btn.setAttribute('aria-label', 'Download');
    if (color) btn.style.color = color;
    btn.append(downloadIcon(size, strokeWidth));
    btn.addEventListener('click', onClick);
    // Keep the site's handlers on parents (tap-to-pause, tap-to-skip, open-in-viewer) from seeing our presses.
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'dblclick']) {
      btn.addEventListener(type, (ev) => ev.stopPropagation());
    }
    return btn;
  }

  // ---------------------------------------------------------------- downloading

  function extFromUrl(url, type) {
    try {
      const m = new URL(url).pathname.match(/\.([a-z0-9]{2,4})$/i);
      const ext = m?.[1].toLowerCase();
      if (ext && ['jpg', 'jpeg', 'png', 'webp', 'heic', 'gif', 'mp4', 'mov', 'm4a'].includes(ext)) return ext;
    } catch {}
    return type === 'image' ? 'jpg' : 'mp4';
  }

  function saveFile(url, filename) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type: 'it-download', url, filename }, (res) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          res?.ok ? resolve() : reject(new Error(res?.error || 'Download failed'));
        });
      } catch {
        // Happens after the extension is reloaded/updated while the tab stays open.
        reject(new Error('SaveKit was updated. Refresh the page and try again.'));
      }
    });
  }

  // m: { type, url, name, parts? }. Saved straight into Downloads (no per-site folders).
  // `parts` = several files for one item
  // (a Facebook video that only exists as separate video and audio tracks).
  async function downloadMedia(m) {
    for (const p of m.parts || [m]) {
      await saveFile(p.url, `${p.name}.${extFromUrl(p.url, p.type)}`);
    }
  }

  async function downloadAll(set) {
    for (const m of set.media) await downloadMedia(m);
  }

  // ---------------------------------------------------------------- picker

  let openMenuCleanup = null;
  function closeMenu() {
    openMenuCleanup?.();
    openMenuCleanup = null;
  }

  function openMenu(anchor, set, { label, current = -1, tall = false }) {
    closeMenu();
    const n = set.media.length;
    const menu = el('div', 'it-menu' + (isDarkTheme() ? ' it-dark' : ''));
    menu.setAttribute('role', 'dialog');
    menu.setAttribute('aria-label', 'Choose what to download');

    const head = el('div', 'it-head');
    const allBtn = el('button', 'it-all', 'Download all');
    allBtn.type = 'button';
    head.append(el('span', 'it-title', label), allBtn);

    const grid = el('div', 'it-grid' + (tall ? ' it-tall' : ''));
    grid.style.gridTemplateColumns = `repeat(${Math.min(n, 4)}, auto)`;

    set.media.forEach((m, i) => {
      const tile = el('button', 'it-item' + (i === current ? ' it-current' : ''));
      tile.type = 'button';
      tile.title = `Download ${m.type} ${i + 1}${i === current ? ' (on screen now)' : ''}`;
      if (m.thumb) {
        const img = el('img');
        img.src = m.thumb;
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        tile.append(img);
      }
      tile.append(el('span', 'it-num', String(i + 1)));
      if (m.type === 'video') tile.append(el('span', 'it-badge', '▶'));
      tile.addEventListener('click', async (e) => {
        e.stopPropagation();
        tile.classList.add('it-busy');
        try {
          await downloadMedia(m);
          tile.classList.add('it-done');
        } catch (err) {
          toast(err.message, true);
        } finally {
          tile.classList.remove('it-busy');
        }
      });
      grid.append(tile);
    });

    allBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      allBtn.disabled = true;
      try {
        await downloadAll(set);
        toast(`Downloading ${n} files…`);
        closeMenu();
      } catch (err) {
        toast(err.message, true);
        allBtn.disabled = false;
      }
    });

    menu.append(head, grid);
    document.body.append(menu);

    // Position above the button when there's room (action bars sit low), else below.
    // No anchor (toolbar-icon fallback) → centre of the screen.
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    let top;
    let left;
    if (anchor) {
      const r = anchor.getBoundingClientRect();
      top = r.top - mh - 8;
      if (top < 8) top = Math.min(r.bottom + 8, innerHeight - mh - 8);
      left = r.left + r.width / 2 - mw / 2;
    } else {
      top = (innerHeight - mh) / 2;
      left = (innerWidth - mw) / 2;
    }
    menu.style.top = `${Math.max(8, top)}px`;
    menu.style.left = `${Math.max(8, Math.min(left, innerWidth - mw - 8))}px`;

    const onDocClick = (e) => {
      if (!menu.contains(e.target) && !anchor?.contains(e.target)) closeMenu();
    };
    const onKey = (e) => e.key === 'Escape' && closeMenu();
    const onScroll = (e) => {
      if (!menu.contains(e.target)) closeMenu();
    };
    // Defer so the click that opened the menu doesn't immediately close it.
    setTimeout(() => document.addEventListener('click', onDocClick, true), 0);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', closeMenu);

    openMenuCleanup = () => {
      menu.remove();
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', closeMenu);
    };
  }

  globalThis.SaveKit = Object.freeze({
    el,
    toast,
    safeName,
    isCountLabel,
    createButton,
    downloadIcon,
    downloadMedia,
    downloadAll,
    openMenu,
    closeMenu,
  });
})();
