/* Wheel Forwarder: settings, status, a wheel test and a test race.
 *
 * Driven by the remote (arrows, OK, Back) or by the wheel itself (D-pad, A = OK, B = Back).
 * The wheel can only be read while the TV holds it: one wheeltest.py session (the service's `test`
 * subscription) runs while the app is open and the PC isn't using the wheel, and serves the
 * navigation, the test view and the race. Leaving the app gives the wheel back to the PC.
 */
(function () {
  'use strict';

  var SVC = 'luna://io.github.arcataroger.wheelforwarder.service/';
  var KEY = { up: 38, down: 40, left: 37, right: 39, ok: 13, back: 461 };
  // The wheel's buttons, pedals and roles come from its profile (service/scripts/wheeltest.py
  // PROFILES) in the session's `ready` event; these defaults (the G923's) only cover the moment before.
  var PROFILE = { pedals: ['Accelerator', 'Brake', 'Clutch'], buttons: {}, roles: { ok: 1, back: 2 } };
  function role(name) { return PROFILE.roles[name]; }
  function glyph(n, cls) {
    var b = PROFILE.buttons[n];
    return b && b[1] ? '<img class="' + (cls || 'g') + '" src="glyphs/' + b[1] + '.png" alt="">' : '';
  }
  function okGlyph() { return glyph(role('ok')) || 'OK'; }
  function backGlyph() { return glyph(role('back')) || 'Back'; }
  var S = {
    view: 'home', focus: 0, col: 0, cfg: null, st: null, confirm: null, adding: false,
    session: null, owned: false, sessionMsg: '', ffFocus: 0, strength: 20, range: 900, ff: false,
    wantSession: true, nav: { hat: null, since: 0, last: 0, buttons: [] },
  };
  var $ = function (id) { return document.getElementById(id); };

  // ---- luna ----

  function luna(method, params, cb, subscribe) {
    if (typeof PalmServiceBridge === 'undefined') return mock(method, params, cb, subscribe);
    return call(SVC + method, params, cb, subscribe);
  }

  function call(uri, params, cb, subscribe) {
    var b = new PalmServiceBridge();
    b.onservicecallback = function (msg) {
      var r; try { r = JSON.parse(msg); } catch (e) { r = { returnValue: false }; }
      if (cb) cb(r);
    };
    if (subscribe) params = Object.assign({ subscribe: true }, params);
    b.call(uri, JSON.stringify(params || {}));
    luna.keep.push(b);                                   // keep it alive until it answers
    if (!subscribe) setTimeout(function () { luna.keep.splice(luna.keep.indexOf(b), 1); }, 30000);
    return b;
  }
  luna.keep = [];

  // ---- the wheel session ----

  function pcHasWheel() {
    var st = S.st && S.st.status;
    return !!(st && st.state === 'attached' && !S.st.testing);
  }

  function startSession() {
    if (S.session) return;
    S.owned = false; S.sessionMsg = 'Taking the wheel…';
    S.session = luna('test', {}, onEvent, true);
    render();
  }

  function stopSession() {
    if (!S.session) return;
    luna('testStop', {}, null);
    if (S.session.cancel) S.session.cancel();
    S.session = null; S.owned = false;
  }

  function onEvent(e) {
    if (e.event === 'ready') {
      S.owned = true; S.ff = e.ff; S.range = e.range || 900; S.sessionMsg = '';
      S.wheel = e;
      if (e.profile) { PROFILE = e.profile; Race.setRoles(PROFILE.roles, PROFILE.buttons); }
      luna('testCommand', { cmd: 'rate', hz: S.view === 'race' ? 60 : 30 }, null);
      if (S.view === 'race') $('racestate').textContent = e.ff ? '' : 'Force feedback isn’t available; driving still works.';
      if (S.view === 'test') testReady();
      render();
    } else if (e.event === 'input') {
      wheelNav(e);
      if (S.view === 'test') showInput(e);
      else if (S.view === 'race') Race.input(e, S.range);
    } else if (e.event === 'status' || e.event === 'error') {
      S.sessionMsg = e.text;
      if (S.view === 'race') $('racestate').textContent = e.text;
      if (S.view === 'test') $('teststate').textContent = e.text;
      if (S.view === 'home') render();
    } else if (e.event === 'ff' && !e.ok) {
      if (S.view === 'race') $('racestate').textContent = 'Force feedback: ' + e.error;
      else $('ffnote').textContent = 'Force feedback: ' + e.error;
    } else if (e.event === 'end') {
      S.session = null; S.owned = false;
      if (S.view === 'race') $('racestate').textContent = 'The wheel went back to the PC. Press Back.';
      if (S.view === 'test') $('teststate').textContent = 'The wheel went back to the PC. Press Back.';
      render();
    }
  }

  // The wheel as a remote: D-pad = arrows (repeats when held), A = OK, B = Back.
  // In the race, the race reads the wheel itself; only B (leave) comes through here.
  var HAT_KEYS = { 0: KEY.up, 2: KEY.right, 4: KEY.down, 6: KEY.left };
  function wheelNav(e) {
    var n = S.nav, now = Date.now(), prev = n.buttons;
    n.buttons = e.buttons || [];
    var pressed = n.buttons.filter(function (b) { return prev.indexOf(b) < 0; });
    if (S.view === 'race') {
      if (pressed.indexOf(role('back')) >= 0) dispatch(KEY.back);
      return;
    }
    if (pressed.indexOf(role('ok')) >= 0) dispatch(KEY.ok);
    if (pressed.indexOf(role('back')) >= 0) dispatch(KEY.back);
    var hat = HAT_KEYS[e.hat] === undefined ? null : e.hat;
    if (hat !== n.hat) {
      n.hat = hat; n.since = now; n.last = now;
      if (hat !== null) dispatch(HAT_KEYS[hat]);
    }
  }
  setInterval(function () {                              // D-pad held: repeat
    var n = S.nav, now = Date.now();
    if (n.hat !== null && S.view !== 'race' && now - n.since > 450 && now - n.last > 150) {
      n.last = now; dispatch(HAT_KEYS[n.hat]);
    }
  }, 50);

  // ---- home ----

  function ago(t) {
    var s = Math.max(0, Math.round(Date.now() / 1000 - t));
    return s < 60 ? 'just now' : s < 3600 ? Math.round(s / 60) + ' min ago' : Math.round(s / 3600) + ' h ago';
  }

  function rows() {
    var c = S.cfg || {}, st = (S.st && S.st.status) || {}, r = [];
    r.push({ key: 'actions', buttons: [{ key: 'race', label: '▶  Test race' }, { key: 'test', label: 'Test the wheel' }] });
    if (S.owned) r.push({ key: 'owner', label: 'The TV is using the wheel', subHtml: 'D-pad moves · ' + okGlyph() + ' selects · ' +
      backGlyph() + ' goes back · the PC gets it back when you leave', value: '', inert: true });
    else if (S.session) r.push({ key: 'owner', label: S.sessionMsg || 'Taking the wheel…', value: '', inert: true });
    else r.push({ key: 'owner', label: pcHasWheel() ? 'The PC is using the wheel' : 'The wheel isn’t in use',
      sub: 'Take it to steer this app with it', value: 'Use it here' });
    r.push({ head: 'Forwarding' });
    r.push({ key: 'enabled', label: 'Share the wheel with the PC', value: c.enabled ? 'On' : 'Off' });
    r.push({ key: 'realtime', label: 'Real-time priority', sub: 'Steadier timing on a busy TV', value: c.realtime ? 'On' : 'Off' });
    r.push({ head: 'Allowed devices' });
    (c.allow || []).forEach(function (ip) {
      var live = st.state === 'attached' && st.client === ip;
      r.push({ key: 'remove', ip: ip, label: ip, sub: live ? 'Connected now' : '',
               value: S.confirm === ip ? 'OK again to remove' : 'Remove' });
    });
    if (!(c.allow || []).length) r.push({ key: 'none', label: 'Nobody yet', sub: 'Add your PC so it can attach the wheel', value: '', inert: true });
    (st.refused || []).forEach(function (x) {
      if ((c.allow || []).indexOf(x.ip) < 0)
        r.push({ key: 'allow', ip: x.ip, label: x.ip, sub: 'Tried to connect · ' + ago(x.at), value: 'Allow', cls: 'warn' });
    });
    r.push({ key: 'add', label: 'Add an address…', value: '', input: S.adding });
    return r;
  }

  function selectable(r) { return r && !r.head && !r.inert; }

  function render() {
    if (S.view !== 'home') return;
    var list = rows(), ul = $('rows');
    if (!selectable(list[S.focus])) S.focus = list.findIndex(selectable);
    if (S.adding && document.activeElement && document.activeElement.tagName === 'INPUT') return;
    ul.innerHTML = '';
    list.forEach(function (r, i) {
      var li = document.createElement('li');
      if (r.head) { li.className = 'head'; li.textContent = r.head; ul.appendChild(li); return; }
      if (r.buttons) {
        li.className = 'actions';
        r.buttons.forEach(function (b, j) {
          var btn = document.createElement('div');
          btn.className = 'btn' + (j === 0 ? ' primary' : '') + (i === S.focus && j === S.col ? ' focus' : '');
          btn.textContent = b.label;
          li.appendChild(btn);
        });
        ul.appendChild(li);
        return;
      }
      li.className = (r.cls || '') + (r.inert ? ' inert' : '') + (i === S.focus ? ' focus' : '');
      if (r.input) {
        var inp = document.createElement('input');
        inp.id = 'ipinput'; inp.placeholder = 'e.g. 192.168.1.20'; inp.inputMode = 'decimal';
        li.appendChild(inp);
        var b0 = document.createElement('b'); b0.textContent = 'OK to save'; li.appendChild(b0);
      } else {
        var d = document.createElement('div');
        d.textContent = r.label;
        if (r.sub || r.subHtml) {
          var sm = document.createElement('small');
          if (r.subHtml) sm.innerHTML = r.subHtml; else sm.textContent = r.sub;   // subHtml: our own fixed markup
          d.appendChild(sm);
        }
        var b = document.createElement('b'); b.textContent = r.value;
        li.appendChild(d); li.appendChild(b);
      }
      ul.appendChild(li);
    });
    var el = ul.children[S.focus];
    if (el) {                                             // keep the focused row in view
      var top = el.offsetTop - ul.offsetTop, bottom = top + el.offsetHeight;
      if (top < ul.scrollTop) ul.scrollTop = top - 8;
      else if (bottom > ul.scrollTop + ul.clientHeight) ul.scrollTop = bottom - ul.clientHeight + 8;
    }
    var inpEl = $('ipinput');
    if (inpEl) setTimeout(function () { inpEl.focus(); }, 0);
    renderFacts();
  }

  function renderFacts() {
    var s = S.st, st = (s && s.status) || {}, c = S.cfg || {}, f = [], pill = $('pill');
    var state, cls;
    if (!s) { state = 'Connecting to the service…'; cls = ''; }
    else if (!s.running || s.stale) { state = 'Server not running'; cls = 'off'; }
    else if (st.state === 'off') { state = 'Forwarding off'; cls = 'off'; }
    else if (S.owned || s.testing || st.state === 'paused') { state = 'The TV has the wheel'; cls = 'wait'; }
    else if (st.state === 'attached') { state = 'Sharing with ' + st.client; cls = 'ok'; }
    else { state = 'Waiting for the PC'; cls = 'wait'; }
    pill.textContent = state; pill.className = 'pill ' + cls;
    f.push(['State', state]);
    if (st.state === 'attached' && st.since) f.push(['Since', new Date(st.since * 1000).toLocaleTimeString()]);
    var dev = st.device;
    f.push(['Wheel', !dev ? 'Not plugged in' : 'G923 · ' + (dev.id === '046d:c26e' ? 'PC mode' : dev.id === '046d:c26d' ? 'Xbox mode' : dev.id) + ' · port ' + dev.busid]);
    if (st.state === 'attached' && st.traffic) {
      var t = st.traffic;
      f.push(['Traffic', Math.round(t.in / t.seconds) + ' in/s · ' + Math.round(t.out / t.seconds) + ' out/s']);
    }
    f.push(['Port', String(c.port || 3240)]);
    var dl = $('facts'); dl.innerHTML = '';
    f.forEach(function (p) {
      var dt = document.createElement('dt'); dt.textContent = p[0];
      var dd = document.createElement('dd'); dd.textContent = p[1];
      dl.appendChild(dt); dl.appendChild(dd);
    });
    $('log').textContent = s && s.log ? s.log.slice(-6).join('\n') : '';
  }

  // First launch after an install: the service runs without root until the Homebrew Channel
  // elevates it; then the old copy quits and the next call starts it as root.
  function elevate() {
    if (S.elevating) return;
    S.elevating = true;
    $('pill').textContent = 'Getting root access…'; $('pill').className = 'pill wait';
    call('luna://org.webosbrew.hbchannel.service/elevateService', { id: SVC.slice(7, -1) }, function (r) {
      if (!r.returnValue) {
        S.elevateError = 'Needs root: install the Homebrew Channel on a rooted TV (' + (r.errorText || 'elevation failed') + ')';
        $('pill').textContent = S.elevateError; $('pill').className = 'pill off';
        return;
      }
      luna('quit', {}, function () { setTimeout(function () { S.elevating = false; refresh(); }, 1500); });
    });
  }

  function refresh() {
    luna('status', {}, function (r) {
      if (!r.returnValue) return;
      if (r.root === false) { if (!S.elevateError) elevate(); return; }
      S.st = r; S.cfg = r.config;
      // Take the wheel for navigation when nobody else is using it.
      if (S.wantSession && !S.session && !document.hidden && !pcHasWheel() && r.status && r.status.device) startSession();
      render();
    });
  }

  function save(change) {
    luna('setConfig', change, function (r) {
      if (r.returnValue) { S.cfg = r.config; render(); setTimeout(refresh, 1200); }
    });
  }

  function activate(r) {
    var c = S.cfg || {};
    if (r.key !== 'remove') S.confirm = null;
    if (r.key === 'actions') { if (r.buttons[S.col].key === 'race') startRace(); else startTest(); }
    else if (r.key === 'owner') { S.wantSession = true; startSession(); }
    else if (r.key === 'enabled') save({ enabled: !c.enabled });
    else if (r.key === 'realtime') save({ realtime: c.realtime ? 0 : 10 });
    else if (r.key === 'allow') save({ allow: (c.allow || []).concat([r.ip]) });
    else if (r.key === 'remove') {
      if (S.confirm === r.ip) { S.confirm = null; save({ allow: c.allow.filter(function (x) { return x !== r.ip; }) }); }
      else { S.confirm = r.ip; render(); }
    } else if (r.key === 'add') {
      if (!S.adding) { S.adding = true; render(); }
      else saveInput();
    }
  }

  function saveInput() {
    var inp = $('ipinput'), v = inp ? inp.value.trim() : '';
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) { if (inp) inp.style.borderColor = '#ff7a45'; return; }
    S.adding = false;
    if (inp) inp.blur();
    save({ allow: ((S.cfg && S.cfg.allow) || []).concat([v]) });
  }

  function homeKey(k) {
    var list = rows();
    if (S.adding) {
      if (k === KEY.ok) saveInput();
      else if (k === KEY.back) { S.adding = false; document.activeElement.blur(); render(); }
      else if (k === KEY.up || k === KEY.down) { S.adding = false; document.activeElement.blur(); move(list, k); }
      return;
    }
    var r = list[S.focus];
    if (k === KEY.up || k === KEY.down) move(list, k);
    else if ((k === KEY.left || k === KEY.right) && r && r.buttons) { S.col = k === KEY.left ? 0 : r.buttons.length - 1; render(); }
    else if (k === KEY.ok && r) activate(r);
    else if (k === KEY.back) leave();
  }

  function move(list, k) {
    var d = k === KEY.up ? -1 : 1, i = S.focus;
    do { i += d; } while (i >= 0 && i < list.length && !selectable(list[i]));
    if (i >= 0 && i < list.length) S.focus = i;
    S.confirm = null;
    render();
  }

  function leave() {
    stopSession();
    window.close();
  }

  // ---- test view ----

  var FF = [
    { effect: 'left', label: 'Nudge left' },
    { effect: 'right', label: 'Nudge right' },
    { effect: 'rumble', label: 'Rumble' },
    { effect: 'spring', label: 'Centering spring', sub: 'Holds until Stop' },
    { effect: 'stop', label: 'Stop all forces' },
    { strength: true, label: 'Strength' },
  ];

  function show(view) {
    S.view = view;
    $('home').hidden = view !== 'home'; $('test').hidden = view !== 'test'; $('race').hidden = view !== 'race';
  }

  function startTest() {
    show('test'); S.ffFocus = 0;
    buildTest();
    if (S.owned) testReady();
    else { $('teststate').textContent = 'Taking the wheel…'; S.wantSession = true; startSession(); }
  }

  function testReady() {
    $('teststate').innerHTML = (S.wheel && S.wheel.profile ? S.wheel.profile.name + ' · ' : '') +
      'D-pad and ' + okGlyph() + ' work here too; ' + backGlyph() + ' goes back.';
    buildTest();
    $('ffnote').textContent = S.ff ? 'Range ' + S.range + '° · ' + S.wheel.slots + ' effect slots' : 'Force feedback isn’t available on this wheel.';
    renderFF();
  }

  function leaveTest() {
    if (S.owned) luna('testCommand', { cmd: 'ff', effect: 'stop' }, null);
    show('home'); refresh(); render();
  }

  function buildTest() {
    var p = $('pedals'); p.innerHTML = '';
    PROFILE.pedals.forEach(function (name, i) {
      p.insertAdjacentHTML('beforeend', '<div class="pedal"><span>' + name + '</span><div class="bar"><i id="pb' + i +
        '"></i></div><span id="pv' + i + '">0%</span></div>');
    });
    var b = $('buttons'); b.innerHTML = '';
    var nums = Object.keys(PROFILE.buttons).map(Number);
    var count = nums.length ? Math.max.apply(null, nums) : 23;
    for (var i = 1; i <= count; i++) {
      var bt = PROFILE.buttons[i];
      b.insertAdjacentHTML('beforeend', '<span id="bt' + i + '">' + (bt && bt[1] ? glyph(i, 'gb') : '<em>' + i + '</em>') +
        '<small>' + i + (bt ? ' · ' + bt[0] : '') + '</small></span>');
    }
    S.buttonCount = count;
    $('hat').textContent = 'D-pad: —';
    $('angle').textContent = '—';
    $('wheel').style.transform = 'rotate(0deg)';
    renderFF();
  }

  function showInput(e) {
    var deg = e.wheel / 32768 * (S.range / 2);
    $('wheel').style.transform = 'rotate(' + deg.toFixed(1) + 'deg)';
    $('angle').textContent = (deg > 0 ? '+' : '') + Math.round(deg) + '°';
    (e.pedals || []).forEach(function (v, i) {
      if (!$('pb' + i)) return;
      var pct = Math.round(v / 255 * 100);
      $('pb' + i).style.width = pct + '%';
      $('pv' + i).textContent = pct + '%';
    });
    for (var i = 1; i <= (S.buttonCount || 0); i++) $('bt' + i).className = e.buttons.indexOf(i) >= 0 ? 'on' : '';
    var dirs = ['Up', 'Up-right', 'Right', 'Down-right', 'Down', 'Down-left', 'Left', 'Up-left'];
    $('hat').textContent = 'D-pad: ' + (e.hat === null || e.hat === undefined ? '—' : dirs[e.hat]);
  }

  function renderFF() {
    var ul = $('ffrows'); ul.innerHTML = '';
    FF.forEach(function (r, i) {
      var li = document.createElement('li');
      li.className = i === S.ffFocus ? 'focus' : '';
      var d = document.createElement('div'); d.textContent = r.label;
      if (r.sub) { var sm = document.createElement('small'); sm.textContent = r.sub; d.appendChild(sm); }
      var b = document.createElement('b');
      b.textContent = r.strength ? '‹ ' + S.strength + '% ›' : (S.ff ? 'OK' : '');
      li.appendChild(d); li.appendChild(b);
      ul.appendChild(li);
    });
  }

  function testKey(k) {
    if (k === KEY.back) { leaveTest(); return; }
    if (k === KEY.up) S.ffFocus = Math.max(0, S.ffFocus - 1);
    else if (k === KEY.down) S.ffFocus = Math.min(FF.length - 1, S.ffFocus + 1);
    else if ((k === KEY.left || k === KEY.right) && FF[S.ffFocus].strength)
      S.strength = Math.max(5, Math.min(50, S.strength + (k === KEY.left ? -5 : 5)));
    else if (k === KEY.ok && S.ff && S.owned && !FF[S.ffFocus].strength)
      luna('testCommand', { cmd: 'ff', effect: FF[S.ffFocus].effect, strength: S.strength }, null);
    renderFF();
  }

  // ---- race ----

  function startRace() {
    show('race');
    $('racestate').textContent = S.owned ? '' : 'Taking the wheel… (the remote works too: arrows and OK)';
    Race.start($('track'), function (force, spring, rumble) {
      if (S.owned && S.ff) luna('testCommand', { cmd: 'game', force: +force.toFixed(3), spring: +spring.toFixed(3), rumble: +rumble.toFixed(3) }, null);
    });
    if (S.owned) luna('testCommand', { cmd: 'rate', hz: 60 }, null);
    else { S.wantSession = true; startSession(); }
  }

  function leaveRace() {
    Race.stop();
    if (S.owned) {
      luna('testCommand', { cmd: 'gameover' }, null);
      luna('testCommand', { cmd: 'rate', hz: 30 }, null);
    }
    show('home'); refresh(); render();
  }

  // ---- keys ----

  function dispatch(k) {
    if (S.view === 'race') { if (k === KEY.back) leaveRace(); else Race.key(k, true); return; }
    if (S.view === 'test') testKey(k); else homeKey(k);
  }

  document.addEventListener('keydown', function (e) {
    var k = e.keyCode === 27 || (e.keyCode === 8 && document.activeElement.tagName !== 'INPUT') ? KEY.back : e.keyCode;
    if ([KEY.up, KEY.down, KEY.left, KEY.right, KEY.ok, KEY.back].indexOf(k) < 0) return;
    if (S.view === 'home' && S.adding && (k === KEY.left || k === KEY.right)) return;   // move the caret
    e.preventDefault();
    dispatch(k);
  });
  document.addEventListener('keyup', function (e) { if (S.view === 'race') Race.key(e.keyCode, false); });

  // Give the wheel back whenever the app isn't on screen.
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (S.view === 'race') leaveRace();
      stopSession();
    } else refresh();
  });
  window.addEventListener('beforeunload', function () { if (S.session) luna('testStop', {}, null); });

  // ---- desktop preview (no TV): canned data ----

  function mock(method, params, cb, subscribe) {
    var cfg = mock.cfg = mock.cfg || { enabled: true, allow: ['192.168.1.20'], realtime: 10, port: 3240 };
    if (method === 'status') cb({ returnValue: true, root: true, running: true, stale: false, config: cfg, testing: false,
      status: { state: 'waiting', client: null, since: 0,
        device: { busid: '1-1', id: '046d:c26e' }, traffic: null,
        refused: [{ ip: '192.168.1.57', at: Date.now() / 1000 - 240 }] },
      log: ['22:43:26 running at real-time priority 10', '22:43:26 listening on port 3240', '22:43:54 attached 1-1 (046d:c26e)'] });
    else if (method === 'setConfig') { Object.assign(cfg, params); cb({ returnValue: true, config: cfg }); }
    else if (method === 'test') {
      setTimeout(function () { cb({ event: 'ready', id: '046d:c26e', ff: true, range: 900, slots: 64, profile: mock.profile }); }, 300);
      var t = 0;
      mock.timer = setInterval(function () {
        t += 0.05;
        cb({ event: 'input', wheel: Math.round(Math.sin(t) * 9000), pedals: [Math.round(120 * (1 + Math.sin(t * 1.7))), 0, 55],
             buttons: Math.sin(t * 3) > 0.6 ? [5] : [], hat: null });
      }, 50);
      return { cancel: function () { clearInterval(mock.timer); } };
    } else if (cb) cb({ returnValue: true });
  }

  mock.profile = { name: 'Logitech G923 (Xbox and PC)', range: 900, pedals: ['Accelerator', 'Brake', 'Clutch'],
    roles: { ok: 1, back: 2, shift_up: 5, shift_down: 6, menu: 7, view: 8, gears: [12, 13, 14, 15, 16, 17] },
    buttons: { 1: ['A', 'cross'], 2: ['B', 'circle'], 3: ['X', 'square'], 4: ['Y', 'triangle'], 5: ['Right paddle', 'r1'],
      6: ['Left paddle', 'l1'], 7: ['Menu', 'options'], 8: ['View', 'share'], 9: ['RSB', 'r3'], 10: ['LSB', 'l3'],
      11: ['Xbox', 'home'], 12: ['Gear 1', null], 13: ['Gear 2', null], 14: ['Gear 3', null], 15: ['Gear 4', null],
      16: ['Gear 5', null], 17: ['Gear 6', null], 18: ['Reverse', null], 19: ['+', 'plus'], 20: ['−', 'minus'],
      21: ['Dial →', 'dial-cw'], 22: ['Dial ←', 'dial-ccw'], 23: ['Dial press', 'dial-press'] } };

  refresh();
  setInterval(function () { if (S.view === 'home' && !document.hidden) refresh(); }, 2000);
})();
