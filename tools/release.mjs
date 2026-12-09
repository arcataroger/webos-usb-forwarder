// Builds a release: the IPK (via build.mjs), its Homebrew Channel manifest, and the site for this
// project's own Homebrew repository (site/apps.json, the format of repo.webosbrew.org/api/apps.json).
//
// Usage: node tools/release.mjs            (REPO=owner/name and TAG=vX.Y.Z from the environment;
//                                           TAG defaults to v<appinfo version>)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const appinfo = JSON.parse(fs.readFileSync(path.join(root, 'app/appinfo.json'), 'utf8'));
const REPO = process.env.REPO || 'arcataroger/webos-usb-forwarder';
const TAG = process.env.TAG || 'v' + appinfo.version;
if (TAG !== 'v' + appinfo.version) {
  console.error(`tag ${TAG} doesn't match app/appinfo.json version ${appinfo.version}`);
  process.exit(1);
}
const [owner, name] = REPO.split('/');
const PAGES = `https://${owner.toLowerCase()}.github.io/${name}`;
const ID = appinfo.id;

execFileSync(process.execPath, [path.join(root, 'build.mjs')], { stdio: 'inherit' });
const ipkName = `${ID}_${appinfo.version}_all.ipk`;
const ipk = fs.readFileSync(path.join(root, 'dist', ipkName));

const manifest = {
  id: ID,
  version: appinfo.version,
  type: appinfo.type,
  title: appinfo.title,
  appDescription: 'Share a racing wheel (or another USB device) plugged into the TV with your PC over USB/IP',
  iconUri: `${PAGES}/icon.png`,
  sourceUrl: `https://github.com/${REPO}`,
  rootRequired: true,
  ipkUrl: `https://github.com/${REPO}/releases/download/${TAG}/${ipkName}`,
  ipkHash: { sha256: crypto.createHash('sha256').update(ipk).digest('hex') },
  ipkSize: ipk.length,
};
fs.writeFileSync(path.join(root, 'dist', `${ID}.manifest.json`), JSON.stringify(manifest, null, 2) + '\n');

const description = `
<p>Plug a racing wheel into your LG TV and play with it on your PC. Wheel Forwarder shares a USB
device plugged into the TV with a PC on the same network over USB/IP, so the PC's own drivers
work: force feedback, pedals and all.</p>
<p>Made for game streaming: stream from the PC to the TV with Moonlight (and Sunshine or Apollo
on the PC), plug the wheel into the TV, and its input goes to the PC while the game's force
feedback comes back. Tested end to end with Forza Horizon 6.</p>
<p><b>Tested with one wheel only:</b> a Logitech G923 for Xbox, on an LG OLED65G5 (webOS 11.2) and a
Windows PC with usbip-win2. Other USB devices that use control, interrupt or bulk transfers should
forward too, untested; webcams and USB audio are not supported.</p>
<p>The app manages sharing (on/off, which PCs may connect), and has a wheel test and a small race
with force feedback. It needs root and asks the Homebrew Channel for it on first launch.</p>
<p><b>Made with AI:</b> written largely by an AI coding agent and tested on the author's TV.</p>
<p>Setup and source: <a href="https://github.com/${REPO}">github.com/${REPO}</a></p>
`.trim();

const site = path.join(root, 'site');
fs.rmSync(site, { recursive: true, force: true });
fs.mkdirSync(path.join(site, 'apps', ID), { recursive: true });
fs.copyFileSync(path.join(root, 'assets', 'largeIcon.png'), path.join(site, 'icon.png'));
fs.writeFileSync(path.join(site, 'apps', ID, 'full_description.html'), description + '\n');
fs.writeFileSync(path.join(site, 'apps.json'), JSON.stringify({
  paging: { page: 1, count: 1, maxPage: 1, itemsTotal: 1, prevUrl: null, nextUrl: null },
  packages: [{
    id: ID,
    title: appinfo.title,
    iconUri: manifest.iconUri,
    // "latest", so the repository always offers the newest release without republishing the site
    manifestUrl: `https://github.com/${REPO}/releases/latest/download/${ID}.manifest.json`,
    manifest,
    pool: 'main',
    category: 'utility',
    shortDescription: 'Use a wheel plugged into the TV on your PC (USB/IP)',
    fullDescriptionUrl: `${PAGES}/apps/${ID}/full_description.html`,
  }],
}, null, 2) + '\n');
fs.writeFileSync(path.join(site, 'index.html'), `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Wheel Forwarder: Homebrew repository</title>
<style>body{font:18px/1.5 system-ui,sans-serif;max-width:46em;margin:3em auto;padding:0 1em;color:#222}code{background:#eee;padding:.1em .3em}</style>
</head><body>
<h1>Wheel Forwarder</h1>
${description}
<h2>Install from this repository</h2>
<p>In the webOS Homebrew Channel: <b>Settings → Repositories → Add repository</b>, then enter</p>
<p><code>${PAGES}/apps.json</code></p>
</body></html>
`);
console.log(`release ${TAG}: dist/${ipkName}, dist/${ID}.manifest.json, site/ (${PAGES})`);
