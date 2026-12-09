// SaveKit helper: Chrome native-messaging host that runs yt-dlp (and ffmpeg) for the
// YouTube trimmer. Installed by install.bat; Chrome starts it only for the SaveKit
// extension (allowed_origins in the host manifest).
//
// Protocol (JSON, 4-byte little-endian length prefix, both ways):
//   → { cmd: "ping" }                         ← { type: "pong", ytdlp, ffmpeg }
//   → { cmd: "download", job: {…} }           ← { type: "progress", phase, percent, speed, eta } … { type: "done", file } | { type: "error", message }
//   → { cmd: "cancel" }                       ← { type: "error", message: "Cancelled" }
//   → { cmd: "reveal", file }                 (opens Explorer with the file selected)
//
// How a job runs (fast either way, nothing is played or recorded):
//   whole video                       → yt-dlp downloads it (4 parallel connections) into Downloads
//   ≤90 s part of a >10 min video     → yt-dlp --download-sections fetches just that part
//   any other part                    → yt-dlp downloads the whole video to a temp folder at full
//                                       speed (~15-30 MB/s), then ffmpeg cuts the part out
//                                       (stream copy, or re-encode for an exact cut).
//   (--download-sections streams through ffmpeg at about 2x real time: too slow for long parts.)
'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
// SAVEKIT_OUT_DIR is for tests only; Chrome starts the helper without it.
const OUT_DIR = process.env.SAVEKIT_OUT_DIR || path.join(os.homedir(), 'Downloads');
const SHORT_PART = 90; // seconds
const LONG_VIDEO = 600; // seconds

// ---------------------------------------------------------------- native messaging

function send(msg) {
  const json = Buffer.from(JSON.stringify(msg), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([len, json]));
}

let inbuf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  inbuf = Buffer.concat([inbuf, chunk]);
  while (inbuf.length >= 4) {
    const n = inbuf.readUInt32LE(0);
    if (inbuf.length < 4 + n) break;
    let msg = null;
    try {
      msg = JSON.parse(inbuf.subarray(4, 4 + n).toString('utf8'));
    } catch {}
    inbuf = inbuf.subarray(4 + n);
    if (msg) handle(msg).catch((err) => send({ type: 'error', message: err.message || String(err) }));
  }
});
// Chrome closed the port (extension reloaded / browser closed): stop what we're doing.
process.stdin.on('end', () => {
  killAll();
  setTimeout(() => process.exit(0), 300);
});

// ---------------------------------------------------------------- child processes

const children = new Set();
let cancelled = false;

function killAll() {
  for (const child of children) {
    // yt-dlp starts ffmpeg itself: kill the whole tree.
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
    else child.kill('SIGTERM');
  }
}

// Runs a program (no shell), calls onLine for each stdout/stderr line. Resolves with the
// last lines of output; rejects with the most useful error line.
function run(file, args, onLine, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, env: { ...process.env, ...env } });
    children.add(child);
    const tail = [];
    const feed = (stream) => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (d) => {
        const parts = (rest + d).split(/\r\n|\n|\r/);
        rest = parts.pop();
        for (const line of parts) {
          if (!line.trim()) continue;
          tail.push(line);
          if (tail.length > 40) tail.shift();
          onLine?.(line);
        }
      });
    };
    feed(child.stdout);
    feed(child.stderr);
    child.on('error', (err) => {
      children.delete(child);
      reject(new Error(`Couldn't start ${path.basename(file)}: ${err.message}`));
    });
    child.on('close', (code) => {
      children.delete(child);
      if (cancelled) return reject(new Error('Cancelled'));
      if (code === 0) return resolve(tail);
      const error = [...tail].reverse().find((l) => /^ERROR:/.test(l)) || tail.slice(-3).join(' · ');
      reject(new Error(error.replace(/^ERROR:\s*/, '') || `${path.basename(file)} exited with code ${code}`));
    });
  });
}

// ---------------------------------------------------------------- jobs

const KINDS = new Set(['video', 'm4a', 'mp3']);

function validate(job) {
  const j = job || {};
  if (!/^[\w-]{11}$/.test(String(j.id))) throw new Error('Bad video id.');
  const start = Number(j.start);
  const end = Number(j.end);
  const duration = Number(j.duration);
  if (![start, end, duration].every(Number.isFinite) || start < 0 || end <= start) throw new Error('Bad time range.');
  if (!KINDS.has(j.kind)) throw new Error('Bad format.');
  const height = Math.max(0, Math.min(8640, Math.floor(Number(j.height) || 0)));
  return { id: j.id, start, end, duration, kind: j.kind, height, exact: !!j.exact, title: String(j.title || j.id) };
}

const stamp = (t) => {
  const s = Math.round(t);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}h` : ''}${m}m${String(s % 60).padStart(2, '0')}s`;
};
const hms = (t) => {
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = (t % 60).toFixed(2).padStart(5, '0');
  return `${h}:${String(m).padStart(2, '0')}:${s}`;
};

function safeTitle(title) {
  const clean = String(title)
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 150);
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(clean) || !clean ? 'youtube' : clean;
}

function uniquePath(file) {
  if (!fs.existsSync(file)) return file;
  const { dir, name, ext } = path.parse(file);
  for (let i = 1; ; i++) {
    const candidate = path.join(dir, `${name} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

// yt-dlp's in-between files for `name`: name.f299.mp4(.part), name.f140.m4a.ytdl,
// name.temp.mp4, name.mp4.part-Frag3.part … Never a finished name.<ext>. (uniquePath() made sure
// `name` is new, so these are this download's.)
const PARTIAL = /\.(part|ytdl|temp)$|\.f\d+\.\w+$|\.temp\.\w+$/;
async function removePartials(dir, name) {
  // taskkill returns before yt-dlp's file handles are closed: retry for a moment.
  for (let attempt = 0; attempt < 10; attempt++) {
    let left = 0;
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(`${name}.`) || !PARTIAL.test(f)) continue;
      try {
        fs.rmSync(path.join(dir, f), { force: true });
      } catch {
        left++;
      }
    }
    if (!left) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

function formatArgs(kind, height, forCut) {
  if (kind === 'video') return ['-S', `${height ? `res:${height},` : ''}vcodec:h264,acodec:aac`, '--merge-output-format', 'mp4'];
  if (kind === 'm4a' || forCut) return ['-f', 'ba[ext=m4a]/ba']; // mp3 parts: cut from the m4a, encode once
  return ['-f', 'ba', '-x', '--audio-format', 'mp3', '--audio-quality', '0'];
}

// yt-dlp output → progress messages. The template line ends with the stream's vcodec
// ("none" = the audio stream of a video+audio download).
function ytdlpProgress(kind, length) {
  return (line) => {
    let m = line.match(/^SKP\s+([\d.]+)%\|([^|]*)\|([^|]*)\|(.*)$/);
    if (m) {
      const phase = kind !== 'video' || m[4].trim() === 'none' ? 'Downloading audio' : 'Downloading video';
      return send({ type: 'progress', phase, percent: Number(m[1]), speed: m[2].trim(), eta: m[3].trim() });
    }
    // --download-sections: ffmpeg's "time=00:00:07.39 … speed=2.03x"
    m = length && line.match(/time=(\d+):(\d+):([\d.]+).*?speed=\s*([\d.]+x)/);
    if (m) {
      const t = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      send({ type: 'progress', phase: 'Downloading the part', percent: Math.min(100, (t / length) * 100), speed: m[4], eta: '' });
    }
  };
}

async function download(job) {
  const j = validate(job);
  cancelled = false;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const whole = j.start <= 0.05 && Math.abs(j.end - j.duration) <= 0.25;
  const length = j.end - j.start;
  const ext = j.kind === 'video' ? 'mp4' : j.kind;
  const base = `${safeTitle(j.title)}${whole ? '' : ` [${stamp(j.start)}-${stamp(j.end)}]`}`;
  const target = uniquePath(path.join(OUT_DIR, `${base}.${ext}`));
  const url = `https://www.youtube.com/watch?v=${j.id}`;
  const common = [
    '--js-runtimes', 'node', // newer yt-dlp needs a JS runtime for YouTube; Node is installed
    '--ffmpeg-location', CONFIG.ffmpeg,
    '--no-playlist', '--no-mtime', '--newline',
    '-N', '4',
    '--progress-template', 'download:SKP %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.vcodec)s',
  ];
  // yt-dlp runs Node for YouTube's JS challenge: make sure it's on PATH.
  const env = { PATH: `${path.dirname(CONFIG.node)}${path.delimiter}${process.env.PATH || ''}` };
  // The file yt-dlp wrote: `name.<ext>` in `dir` (ext can differ, e.g. webm when there's no m4a).
  const written = (dir, name) =>
    fs.readdirSync(dir)
      .filter((f) => f.startsWith(`${name}.`) && !/\.(part|ytdl|temp)$|\.f\d+\./.test(f))
      .map((f) => path.join(dir, f))[0];

  // --download-sections only pays off for a short part of a long video; for anything
  // else, downloading the whole thing at full speed and cutting locally is faster.
  const sections = !whole && length <= SHORT_PART && j.duration > LONG_VIDEO;
  if (whole || sections) {
    // Whole video, or a short part straight from YouTube.
    const name = path.basename(target, `.${ext}`);
    const args = [...common, ...formatArgs(j.kind, j.height, false), '-P', path.dirname(target), '-o', `${name.replace(/%/g, '%%')}.%(ext)s`];
    if (!whole) {
      args.push('--download-sections', `*${hms(j.start)}-${hms(j.end)}`);
      if (j.exact) args.push('--force-keyframes-at-cuts');
    }
    args.push(url);
    try {
      await run(CONFIG.ytdlp, args, ytdlpProgress(j.kind, whole ? 0 : length), env);
    } catch (err) {
      await removePartials(path.dirname(target), name); // cancelled or failed: don't leave .part files in Downloads
      throw err;
    }
    return fs.existsSync(target) ? target : written(path.dirname(target), name) || target;
  }

  // Long part: whole video at full speed into a temp folder, then cut it locally.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'savekit-'));
  try {
    const args = [...common, ...formatArgs(j.kind, j.height, true), '-P', tmp, '-o', 'full.%(ext)s', url];
    await run(CONFIG.ytdlp, args, ytdlpProgress(j.kind, 0), env);
    const full = written(tmp, 'full');
    if (!full) throw new Error("yt-dlp finished but the downloaded file wasn't found.");

    const cut = ['-hide_banner', '-nostats', '-progress', 'pipe:1', '-y', '-ss', String(j.start), '-i', full, '-t', String(length)];
    if (j.kind === 'video') {
      cut.push('-map', '0:v:0', '-map', '0:a:0?');
      if (j.exact) cut.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'aac', '-b:a', '192k');
      else cut.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
      cut.push('-movflags', '+faststart');
    } else if (j.kind === 'm4a') {
      cut.push('-vn', '-c:a', 'copy', '-movflags', '+faststart');
    } else {
      cut.push('-vn', '-c:a', 'libmp3lame', '-q:a', '0');
    }
    cut.push(target);
    send({ type: 'progress', phase: j.exact && j.kind === 'video' ? 'Cutting (exact, re-encoding)' : 'Cutting', percent: 0, speed: '', eta: '' });
    await run(CONFIG.ffmpeg, cut, (line) => {
      const m = line.match(/^out_time_us=(\d+)/);
      if (m) send({ type: 'progress', phase: j.exact && j.kind === 'video' ? 'Cutting (exact, re-encoding)' : 'Cutting', percent: Math.min(100, (Number(m[1]) / 1e6 / length) * 100), speed: '', eta: '' });
    });
    return target;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- commands

function version(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 15000 }, (err, stdout) => resolve(err ? null : String(stdout).split(/\r?\n/)[0].trim()));
  });
}

let busy = false;
async function handle(msg) {
  if (msg.cmd === 'ping') {
    const [ytdlp, ffmpeg] = await Promise.all([version(CONFIG.ytdlp, ['--version']), version(CONFIG.ffmpeg, ['-version'])]);
    return send({ type: 'pong', ytdlp, ffmpeg: ffmpeg ? ffmpeg.replace(/^ffmpeg version\s*/, '').split(' ')[0] : null });
  }
  if (msg.cmd === 'cancel') {
    cancelled = true;
    return killAll();
  }
  if (msg.cmd === 'reveal') {
    const file = String(msg.file || '');
    if (file && path.resolve(file).startsWith(OUT_DIR) && fs.existsSync(file)) spawn('explorer.exe', [`/select,${file}`], { detached: true, windowsHide: false });
    return;
  }
  if (msg.cmd === 'download') {
    if (busy) return send({ type: 'error', message: 'A download is already running.' });
    busy = true;
    try {
      const file = await download(msg.job);
      send({ type: 'done', file });
    } catch (err) {
      send({ type: 'error', message: err.message || String(err) });
    } finally {
      busy = false;
    }
  }
}
