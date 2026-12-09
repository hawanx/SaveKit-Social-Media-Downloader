// SaveKit on clipscutter.com (content script, isolated world).
//
// The YouTube panel sends parts of videos here (and, without the SaveKit helper, whole videos of
// up to 10 minutes). background.js opens https://www.clipscutter.com/cutter/<video id> in a new
// tab and keeps the pick { start, end, kind, height } for that tab. This script asks for it (a
// tab you opened yourself has none, so it's left alone) and does on the page what you would do
// by hand. The pick isn't put in the URL: a #hash there stops the page's Trim Now from working.
// Steps:
//  0. pastes the video's link into the page's box and presses Trim Now (opened by link, the
//     cutter page doesn't load the video by itself),
//  1. picks the format (MP4 / M4A / MP3) and the best quality up to `height` that the plan
//     allows (it skips the 💎 premium ones),
//  2. types the start and end times into the page's time boxes,
//  3. clicks Create, and when the clip is ready, its Download button.
// It never calls clipscutter's API itself: the page does that, with its own captcha. If a step
// doesn't work (the page changed), it says so and leaves the rest to you.
(() => {
  'use strict';
  const T = globalThis.SaveKit;
  if (!T) return;
  const { toast } = T;

  let job = null; // { start, end, kind, height }, from background.js

  const FORMAT = { video: 'MP4', m4a: 'M4A', mp3: 'MP3' };
  const FORMAT_NAME = /^(MP4|WEBM|MP3|M4A|OGG|OPUS)$/;
  const QUALITY_NAME = /^\d{3,4}p(60)?$|^Default$/;
  const LOAD_TIMEOUT = 90e3; // the page loads the video's formats first
  const START_TIMEOUT = 180e3; // until the clip shows up in the list (incl. "create again?" dialogs)
  const CLIP_TIMEOUT = 30 * 60e3; // until it's cut and ready

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const text = (n) => (n?.textContent || '').trim();
  async function waitFor(find, timeout, every = 250) {
    const until = Date.now() + timeout;
    for (;;) {
      const found = find();
      if (found) return found;
      if (Date.now() > until) return null;
      await sleep(every);
    }
  }
  const say = (msg, isError = false) => toast(`SaveKit: ${msg}`, isError);

  // ---------------------------------------------------------------- the page's controls

  // Time boxes: two groups (start, end) of four numeric inputs each: hours, minutes, seconds, tenths.
  function timeBoxes() {
    const groups = new Map();
    for (const input of document.querySelectorAll('input[inputmode="numeric"]')) {
      const list = groups.get(input.parentElement) || [];
      list.push(input);
      groups.set(input.parentElement, list);
    }
    const fours = [...groups.values()].filter((g) => g.length === 4);
    return fours.length >= 2 ? { start: fours[0], end: fours[1] } : null;
  }
  const secondsIn = (group) => {
    const [h, m, s, t] = group.map((i) => Number(i.value) || 0);
    return h * 3600 + m * 60 + s + t / 10;
  };

  // The page's inputs are React-controlled: set the value the way typing does, then tell React.
  const setNative = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  async function typeTime(group, t) {
    const tenths = Math.round(t * 10);
    const parts = [Math.floor(tenths / 36000), Math.floor((tenths % 36000) / 600), Math.floor((tenths % 600) / 10), tenths % 10];
    for (let i = 0; i < 4; i++) {
      setNative.call(group[i], i === 1 || i === 2 ? String(parts[i]).padStart(2, '0') : String(parts[i]));
      group[i].dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(40);
    }
  }

  // Dropdowns are focusable divs showing the current choice; their list (ul > li) only exists
  // while they're open. They open on focus, and a mousedown on the field toggles them while focused.
  const dropdown = (re) => [...document.querySelectorAll('div[tabindex="0"]')].find((d) => re.test(text(d.firstElementChild)));
  async function choose(box, pick) {
    const field = box.firstElementChild;
    const toggle = () => field.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const listed = () => {
      const li = [...box.querySelectorAll('li')];
      return li.length ? li : null;
    };
    box.focus();
    let items = await waitFor(listed, 600);
    if (!items) {
      // A tab that isn't in front gets no focus events (focus() still moves the focus there):
      // open it the way a click on it does.
      toggle();
      items = await waitFor(listed, 2500);
    }
    const item = items && pick(items);
    if (item) item.click();
    await sleep(300);
    if (listed()) toggle(); // still open (no blur event in a background tab): close it
    if (document.activeElement === box) box.blur();
    return !!item;
  }
  const isPremium = (li) => !!li.querySelector('[class*="diamond"]');

  async function pickFormat() {
    const want = FORMAT[job.kind];
    const box = dropdown(FORMAT_NAME);
    if (!box) return false;
    if (text(box.firstElementChild) === want) return true;
    const ok = await choose(box, (items) => items.find((li) => text(li) === want));
    await sleep(500); // the quality list changes with the format
    return ok;
  }

  // Best quality up to job.height (0 = best) that isn't premium. Returns what it skipped.
  async function pickQuality() {
    if (job.kind !== 'video') return { ok: true };
    const box = dropdown(QUALITY_NAME);
    if (!box) return { ok: false };
    let premiumSkipped = false;
    const ok = await choose(box, (items) => {
      const options = items
        .map((li) => ({ li, h: parseInt(text(li), 10), premium: isPremium(li) }))
        .filter((o) => o.h > 0);
      const allowed = options.filter((o) => !o.premium);
      const fit = allowed.filter((o) => !job.height || o.h <= job.height);
      const chosen = fit[0] || allowed[allowed.length - 1];
      premiumSkipped = !!chosen && options.some((o) => o.premium && o.h > chosen.h && (!job.height || o.h <= job.height));
      return chosen?.li;
    });
    return { ok, premiumSkipped };
  }

  // On load the page picks a default window once (for long videos, a part in the middle).
  // Wait until the time boxes stop changing, so that doesn't overwrite ours.
  async function settled(boxes) {
    let last = '';
    let sameSince = Date.now();
    const until = Date.now() + 10e3;
    while (Date.now() < until) {
      const now = [...boxes.start, ...boxes.end].map((i) => i.value).join(',');
      if (now !== last) {
        last = now;
        sameSince = Date.now();
      } else if (Date.now() - sameSince >= 1500 && secondsIn(boxes.end) > 0) return;
      await sleep(200);
    }
  }

  async function setTimes() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const boxes = timeBoxes();
      if (!boxes) return false;
      await typeTime(boxes.start, job.start);
      await typeTime(boxes.end, job.end);
      await sleep(300);
      const now = timeBoxes();
      if (now && Math.abs(secondsIn(now.start) - job.start) < 0.06 && Math.abs(secondsIn(now.end) - job.end) < 0.06) return true;
    }
    return false;
  }

  // Opened by link, /cutter/<id> doesn't load the video by itself (checked live 2026-12-01): only
  // its "Paste YouTube video link" box + Trim Now does. So do that, as you would.
  async function trimNow() {
    const id = decodeURIComponent(location.pathname.split('/')[2] || '');
    if (!/^[\w-]{11}$/.test(id)) return false;
    const input = await waitFor(() => document.querySelector('input[placeholder*="YouTube" i]'), 15e3);
    if (!input) return false;
    setNative.call(input, `https://www.youtube.com/watch?v=${id}`);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(300);
    // Its text is "TrimTrim Now" (a short label for phones + the full one).
    const button = [...document.querySelectorAll('button')].find((b) => /trim now/i.test(text(b)));
    if (!button) return false;
    button.click();
    return true;
  }

  const clipItems = () => [...document.querySelectorAll('[class*="clipListItem"]')];
  const downloadButtons = () => [...document.querySelectorAll('button[title="Download"]')];
  const createButton = () => [...document.querySelectorAll('button')].find((b) => text(b) === 'Create' && !b.disabled);

  // ---------------------------------------------------------------- run

  async function run() {
    say('loading the video on clipscutter…');
    let boxes = await waitFor(timeBoxes, 4000);
    if (!boxes && (await trimNow())) boxes = await waitFor(timeBoxes, LOAD_TIMEOUT);
    if (!boxes) return say("clipscutter didn't load the video, so the times weren't filled in.", true);

    const formatOk = await pickFormat();
    const { ok: qualityOk, premiumSkipped } = await pickQuality();
    await settled(timeBoxes() || boxes);
    if (!(await setTimes())) return say(`couldn't fill in the times. Set them yourself: ${fmtTime(job.start)} to ${fmtTime(job.end)}.`, true);
    if (!formatOk || !qualityOk) say(`couldn't choose ${FORMAT[job.kind]}${job.kind === 'video' ? ' and the quality' : ''}. Check them, then click Create.`, true);

    const create = await waitFor(createButton, 10e3);
    if (!create) return say('times filled in. Click Create to make the clip.', true);
    if (!formatOk || !qualityOk) return; // let the user check the format first

    const itemsBefore = new Set(clipItems());
    const buttonsBefore = new Set(downloadButtons());
    create.click();
    say(premiumSkipped ? 'making the clip (higher qualities need clipscutter Pro)…' : 'making the clip… it downloads when it is ready.');

    // Our clip: the list item that wasn't there before.
    const mine = await waitFor(() => clipItems().find((it) => !itemsBefore.has(it)), START_TIMEOUT, 500);
    if (!mine) return say("clipscutter didn't start the clip. Check the message on the page.", true);

    const button = await waitFor(() => {
      if (mine.isConnected) return mine.querySelector('button[title="Download"]');
      return downloadButtons().find((b) => !buttonsBefore.has(b)); // the list was redrawn
    }, CLIP_TIMEOUT, 1000);
    if (!button) return say('the clip is taking long. Click its Download button when it is ready.', true);
    button.click();
    say('clip ready, downloading.');
  }

  function fmtTime(t) {
    const tenths = Math.round(t * 10);
    const h = Math.floor(tenths / 36000);
    const m = Math.floor((tenths % 36000) / 600);
    const s = ((tenths % 600) / 10).toFixed(1).padStart(4, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  // Only a tab SaveKit opened has a pick; it's handed out once, so a reload doesn't start another clip.
  try {
    chrome.runtime.sendMessage({ type: 'it-cc-job' }, (pick) => {
      if (chrome.runtime.lastError || !pick || !(pick.start >= 0 && pick.end > pick.start)) return;
      job = pick;
      run().catch((err) => say(`something went wrong: ${err?.message || err}`, true));
    });
  } catch {}
})();
