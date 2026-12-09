// Wheel Forwarder service (root, elevated through Homebrew Channel).
//
// On start it installs the USB/IP server (scripts/usbipd.py, run.sh, wheeltest.py) into
// ~/.config/usbforward/, writes a default config.json, a Homebrew Channel boot hook, and starts
// run.sh (restarting the server when its code changed). The server re-reads config.json itself.
//
// Methods: status, setConfig, test (subscription: the wheel test's events), testCommand, testStop,
// quit (exit, so the next call starts the service again, elevated after the app asked the
// Homebrew Channel's elevateService).

'use strict';

const Service = require('webos-service');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const SERVICE_ID = 'io.github.arcataroger.wheelforwarder.service';
const DIR = '/home/root/.config/usbforward';
const CONFIG = DIR + '/config.json';
const RUNNER = DIR + '/run.sh';
const STATUS = '/tmp/usbforward/status.json';
const LOG = '/tmp/usbipd.log';
const BOOT_HOOK = '/var/lib/webosbrew/init.d/usbforward';
const SCRIPTS = ['usbipd.py', 'run.sh', 'wheeltest.py'];
const DEFAULTS = { enabled: true, allow: [], devices: ['046d:c26d', '046d:c26e'], realtime: 10, port: 3240 };

const service = new Service(SERVICE_ID);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeAtomic(file, text, mode) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text, { mode: mode || 0o644 });
  fs.renameSync(tmp, file);
}

const hash = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

function pids(pattern) {
  try {
    return childProcess.execFileSync('pgrep', ['-f', pattern]).toString().trim().split(/\s+/).filter(Boolean);
  } catch (e) {
    return [];
  }
}

const runnerPids = () => pids('^/bin/sh ' + RUNNER);
const serverPids = () => pids('^python3 ' + DIR + '/usbipd.py');

function startRunner() {
  if (runnerPids().length) return;
  const p = childProcess.spawn('/bin/sh', [RUNNER], { detached: true, stdio: 'ignore' });
  p.unref();
}

function restartServer() {
  // run.sh restarts the server 5 s after it exits; kill both for an immediate restart.
  for (const pid of runnerPids().concat(serverPids())) {
    try {
      process.kill(parseInt(pid, 10));
    } catch (e) {}
  }
  setTimeout(startRunner, 500);
}

function install() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  let changed = false;
  for (const name of SCRIPTS) {
    const src = fs.readFileSync(path.join(__dirname, 'scripts', name));
    const dest = path.join(DIR, name);
    let old = null;
    try {
      old = fs.readFileSync(dest);
    } catch (e) {}
    if (!old || hash(old) !== hash(src)) {
      writeAtomic(dest, src, name.endsWith('.sh') ? 0o755 : 0o644);
      if (name !== 'wheeltest.py') changed = true;
    }
  }
  const cfg = Object.assign({}, DEFAULTS, readJson(CONFIG, {}));
  writeAtomic(CONFIG, JSON.stringify(cfg, null, 2) + '\n', 0o600);
  const hook = '#!/bin/sh\n# Wheel Forwarder: share the wheel with the PC over USB/IP, from boot.\n' +
    '[ -x ' + RUNNER + ' ] && (' + RUNNER + ' &)\n';
  let oldHook = '';
  try {
    oldHook = fs.readFileSync(BOOT_HOOK, 'utf8');
  } catch (e) {}
  if (oldHook !== hook) writeAtomic(BOOT_HOOK, hook, 0o755);
  if (changed && serverPids().length) restartServer();
  else startRunner();
}

try {
  install();
} catch (e) {
  console.error('install failed: ' + e.message);
}

function logTail(n) {
  try {
    const lines = fs.readFileSync(LOG, 'utf8').trim().split('\n');
    return lines.slice(-n);
  } catch (e) {
    return [];
  }
}

service.register('status', (message) => {
  const st = readJson(STATUS, null);
  message.respond({
    returnValue: true,
    root: process.getuid ? process.getuid() === 0 : false,
    running: serverPids().length > 0,
    config: readJson(CONFIG, DEFAULTS),
    status: st,
    stale: st ? Date.now() / 1000 - st.updated > 15 : true,
    testing: !!test,
    log: logTail(12),
  });
});

const IP = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

// payload: any of enabled (bool), allow (list of IPv4 addresses), realtime (0-40).
service.register('setConfig', (message) => {
  const p = message.payload;
  const cfg = Object.assign({}, DEFAULTS, readJson(CONFIG, {}));
  if ('enabled' in p) cfg.enabled = !!p.enabled;
  if ('allow' in p) {
    if (!Array.isArray(p.allow) || !p.allow.every((ip) => IP.test(ip))) {
      message.respond({ returnValue: false, errorText: 'allow must be a list of IPv4 addresses' });
      return;
    }
    cfg.allow = Array.from(new Set(p.allow));
  }
  if ('realtime' in p) cfg.realtime = Math.max(0, Math.min(40, parseInt(p.realtime, 10) || 0));
  try {
    writeAtomic(CONFIG, JSON.stringify(cfg, null, 2) + '\n', 0o600);
    message.respond({ returnValue: true, config: cfg });
  } catch (e) {
    message.respond({ returnValue: false, errorText: String(e.message || e) });
  }
});

// ---- the wheel test ----

let test = null; // { proc, subscribers: Set<message> }

function endTest() {
  if (!test) return;
  try {
    test.proc.stdin.write('{"cmd":"quit"}\n');
  } catch (e) {}
  const proc = test.proc;
  setTimeout(() => {
    try {
      proc.kill('SIGTERM');
    } catch (e) {}
  }, 3000);
}

service.register(
  'test',
  (message) => {
    if (!message.isSubscription) {
      message.respond({ returnValue: false, errorText: 'subscribe to receive the test events' });
      return;
    }
    if (test) {
      test.subscribers.add(message);
      message.respond({ returnValue: true, event: 'status', text: 'Test already running' });
      return;
    }
    const proc = childProcess.spawn('python3', ['-u', DIR + '/wheeltest.py'], { stdio: ['pipe', 'pipe', 'pipe'] });
    test = { proc, subscribers: new Set([message]) };
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let ev;
        try {
          ev = JSON.parse(line);
        } catch (e) {
          continue;
        }
        ev.returnValue = true;
        for (const m of test ? test.subscribers : []) m.respond(ev);
      }
    });
    proc.stderr.on('data', (d) => console.error('wheeltest: ' + d));
    proc.on('exit', () => {
      const subs = test ? test.subscribers : new Set();
      test = null;
      for (const m of subs) m.respond({ returnValue: true, event: 'end' });
    });
    message.respond({ returnValue: true, event: 'status', text: 'Starting the test…' });
  },
  (message) => {
    // the app went away: end the test when nobody is watching
    if (!test) return;
    test.subscribers.delete(message);
    if (!test.subscribers.size) endTest();
  },
);

// payload: {cmd: "ff", effect: "left"|"right"|"rumble"|"spring"|"stop", strength: 0-100}
service.register('testCommand', (message) => {
  if (!test) {
    message.respond({ returnValue: false, errorText: 'no test running' });
    return;
  }
  test.proc.stdin.write(JSON.stringify(message.payload) + '\n');
  message.respond({ returnValue: true });
});

service.register('testStop', (message) => {
  endTest();
  message.respond({ returnValue: true });
});

// After the Homebrew Channel has elevated this service, the running (non-root) copy has to go.
service.register('quit', (message) => {
  message.respond({ returnValue: true });
  setTimeout(() => process.exit(0), 200);
});
