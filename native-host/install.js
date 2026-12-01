// Installs the SaveKit helper (Windows): finds node / yt-dlp / ffmpeg, writes config.json,
// the host launcher and its manifest, and registers the host for Chrome, Edge and Brave
// under HKCU (no admin rights needed). Run via install.bat; uninstall.bat removes it.
'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HOST = 'com.savekit.ytdlp';
const here = __dirname;
const extManifest = JSON.parse(fs.readFileSync(path.join(here, '..', 'manifest.json'), 'utf8'));

// Chrome's extension id = first 16 bytes of sha256(public key), hex digits mapped 0-f → a-p.
function extensionId(keyB64) {
  const hash = crypto.createHash('sha256').update(Buffer.from(keyB64, 'base64')).digest();
  return [...hash.subarray(0, 16).toString('hex')].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');
}

// PATH as Windows has it now (winget installs update it, but this window may be older).
function freshPath() {
  try {
    const ps = "[Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine')";
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
  } catch {
    return process.env.PATH;
  }
}

function which(name) {
  try {
    return execFileSync('where.exe', [name], { encoding: 'utf8', env: { ...process.env, PATH: freshPath() } })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => /\.exe$/i.test(s));
  } catch {
    return null;
  }
}

function wingetPackage(prefix, exe) {
  const root = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  if (!fs.existsSync(root)) return null;
  for (const dir of fs.readdirSync(root).filter((d) => d.startsWith(prefix))) {
    const stack = [path.join(root, dir)];
    while (stack.length) {
      const d = stack.pop();
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.name.toLowerCase() === exe) return p;
      }
    }
  }
  return null;
}

function fail(msg) {
  console.error(`\n  ✗ ${msg}\n`);
  process.exit(1);
}

if (process.platform !== 'win32') fail('This installer is for Windows.');
if (!extManifest.key) fail("manifest.json has no \"key\", so the extension id isn't fixed.");

const node = process.execPath;
const ytdlp = which('yt-dlp') || wingetPackage('yt-dlp.yt-dlp', 'yt-dlp.exe');
const ffmpeg = which('ffmpeg') || wingetPackage('Gyan.FFmpeg', 'ffmpeg.exe');
if (!ytdlp) fail('yt-dlp not found. Install it with:  winget install yt-dlp.yt-dlp   then run this again.');
if (!ffmpeg) fail('ffmpeg not found. Install it with:  winget install Gyan.FFmpeg   then run this again.');

const id = extensionId(extManifest.key);
fs.writeFileSync(path.join(here, 'config.json'), JSON.stringify({ node, ytdlp, ffmpeg }, null, 2));
const launcher = path.join(here, 'savekit-host.bat');
fs.writeFileSync(launcher, `@echo off\r\n"${node}" "%~dp0savekit-host.js" %*\r\n`);
const hostManifest = path.join(here, `${HOST}.json`);
fs.writeFileSync(
  hostManifest,
  JSON.stringify(
    { name: HOST, description: 'SaveKit helper: runs yt-dlp for the YouTube trimmer', path: launcher, type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] },
    null,
    2
  )
);

const browsers = {
  Chrome: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
  Edge: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
  Brave: 'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts',
};
for (const [name, key] of Object.entries(browsers)) {
  execFileSync('reg.exe', ['add', `${key}\\${HOST}`, '/ve', '/t', 'REG_SZ', '/d', hostManifest, '/f'], { stdio: 'ignore' });
  console.log(`  ✓ registered for ${name}`);
}
console.log(`
  SaveKit helper installed.
    extension id : ${id}
    node         : ${node}
    yt-dlp       : ${ytdlp}
    ffmpeg       : ${ffmpeg}
  Reload SaveKit in chrome://extensions, then refresh YouTube.
  Keep yt-dlp updated:  winget upgrade yt-dlp.yt-dlp
`);
