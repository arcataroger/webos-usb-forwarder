/* Test race: a small pseudo-3D driving game for checking the wheel's input and force feedback.
 * Plain 2D canvas at 960x540 (scaled up by CSS), so the TV's GPU has little to do.
 *
 * Race.start(canvas, send)  send(force, spring, rumble) is called ~25 times a second
 * Race.input(e)             wheel events from wheeltest.py: {wheel, pedals[3], buttons, hat}
 * Race.key(code, down)      remote/keyboard fallback: arrows steer, Up/Down = throttle/brake, OK = restart
 *
 * Gearbox: 6 speeds. Automatic (default) or manual: paddles shift (right up, left down), the
 * clutch pedal disengages the drive (a shift without it gives a small kick), and a Driving Force
 * Shifter's gears select the gear directly. View toggles automatic/manual, Menu restarts.
 * Button numbers come from the wheel's profile (Race.setRoles).
 * Race.stop()
 *
 * Forces (all scaled again by the helper's 50% cap):
 *   spring: centering, stiffer with speed       force: pull to the outside of curves, knocks
 *   rumble: off the road (and a little on the kerbs)
 */
(function () {
  'use strict';

  var W = 960, H = 540;
  var SEG = 200, ROAD = 2000, LANES = 3, RUMBLE = 3, DRAW = 160;
  var CAM_H = 1000, CAM_DEPTH = 1 / Math.tan((100 / 2) * Math.PI / 180);
  var MAX_SPEED = SEG * 60, ACCEL = MAX_SPEED / 4, BRAKE = -MAX_SPEED, DRAG = -MAX_SPEED / 5;
  var OFFROAD_MAX = MAX_SPEED / 4, CENTRIFUGAL = 0.33, STEER_DEG = 120;
  var RATIOS = [0, 3.4, 2.35, 1.75, 1.35, 1.08, 0.88], TOP = 0.88;
  var IDLE = 900, REDLINE = 7200, LIMIT = 7600, UPSHIFT = 6600, DOWNSHIFT = 2700;
  // Button roles from the wheel's profile (Race.setRoles); these are the G923's.
  var ROLES = { shift_up: 5, shift_down: 6, menu: 7, view: 8, back: 2, gears: [12, 13, 14, 15, 16, 17] };
  var COLORS = {
    light: { road: '#6b6b6b', grass: '#1f7a32', rumble: '#e8e8e8', lane: '#d8d8d8' },
    dark: { road: '#646464', grass: '#1a6b2b', rumble: '#c8322e', lane: null },
    start: { road: '#e8e8e8', grass: '#1f7a32', rumble: '#e8e8e8', lane: null },
  };

  var R = null;    // the running race
  var GLYPH = {};  // role -> loaded glyph image (app/glyphs), from the wheel's profile
  function loadGlyphs(buttons) {
    GLYPH = {};
    ['shift_up', 'shift_down', 'menu', 'view', 'back'].forEach(function (r) {
      var b = buttons && buttons[ROLES[r]];
      if (b && b[1]) { var im = new Image(); im.src = 'glyphs/' + b[1] + '.png'; GLYPH[r] = im; }
    });
  }

  // A centred line of text and glyphs: parts are strings or glyph names prefixed with '@'.
  function iconLine(ctx, parts, y, size) {
    var w = 0, gap = 6;
    parts.forEach(function (p) { w += p[0] === '@' ? size + gap : ctx.measureText(p).width; });
    var x = W / 2 - w / 2;
    parts.forEach(function (p) {
      if (p[0] === '@') {
        var im = GLYPH[p.slice(1)];
        if (im && im.complete && im.naturalWidth) ctx.drawImage(im, x, y - 2, size, size);
        else { var t = '[' + p.slice(1).replace('_', ' ') + ']'; ctx.fillText(t, x, y); x += ctx.measureText(t).width - size; }
        x += size + gap;
      }
      else { ctx.fillText(p, x, y); x += ctx.measureText(p).width; }
    });
  }

  // ---- the track ----

  function buildTrack() {
    var segs = [];
    function lastY() { return segs.length ? segs[segs.length - 1].p2.y : 0; }
    function add(curve, y) {
      var n = segs.length;
      segs.push({ index: n, curve: curve, cars: [], posts: n % 16 === 0,
        p1: { x: 0, y: lastY(), z: n * SEG, s: {} }, p2: { x: 0, y: y, z: (n + 1) * SEG, s: {} },
        color: Math.floor(n / RUMBLE) % 2 ? COLORS.dark : COLORS.light });
    }
    var ease = function (a, b, p) { return a + (b - a) * ((-Math.cos(p * Math.PI) / 2) + 0.5); };
    function road(enter, hold, leave, curve, hill) {
      var y0 = lastY(), y1 = y0 + (hill || 0) * SEG, total = enter + hold + leave, n;
      for (n = 0; n < enter; n++) add(ease(0, curve, n / enter), ease(y0, y1, n / total));
      for (n = 0; n < hold; n++) add(curve, ease(y0, y1, (enter + n) / total));
      for (n = 0; n < leave; n++) add(ease(curve, 0, n / leave), ease(y0, y1, (enter + hold + n) / total));
    }
    road(25, 25, 25, 0, 0);
    road(50, 50, 50, 2, 20);           // long right, up a hill
    road(25, 25, 25, 0, -20);
    road(40, 30, 40, -4, 0);           // sharp left
    road(30, 30, 30, 3, 30);           // S-bend over a crest
    road(30, 30, 30, -3, -30);
    road(50, 100, 50, 0, 0);           // the straight
    road(40, 60, 40, -2, 40);
    road(40, 60, 40, 5, -40);          // hairpin-ish right, downhill
    road(30, 30, 30, -1.5, 0);
    road(60, 40, 60, 0, -lastY() / SEG);  // back to the start's height
    for (var i = 0; i < 4; i++) segs[i].color = COLORS.start;
    return segs;
  }

  function addCars(segs) {
    var cars = [], palette = ['#d9483b', '#3b7dd9', '#e3b52d', '#9a4bd9', '#2db87a', '#e07a2d', '#c8c8c8', '#d93b8f'];
    for (var i = 0; i < 8; i++) {
      var z = (i + 1) * segs.length * SEG / 9;
      var car = { x: [-0.66, 0, 0.66][i % 3], z: z, speed: MAX_SPEED * (0.35 + 0.05 * (i % 5)), color: palette[i] };
      cars.push(car);
      segOf(segs, z).cars.push(car);
    }
    return cars;
  }

  function segOf(segs, z) { return segs[Math.floor(z / SEG) % segs.length]; }

  // ---- update ----

  function update(dt) {
    var segs = R.segs, len = segs.length * SEG;
    var speedPct = R.speed / MAX_SPEED;
    var seg = segOf(segs, R.pos + CAM_H * CAM_DEPTH);   // the player's segment (just ahead of the camera)
    var steer = R.useWheel ? Math.max(-1, Math.min(1, R.wheelDeg / STEER_DEG)) : R.keySteer;
    var throttle = R.useWheel ? R.throttle : (R.keys.up ? 1 : 0);
    var brake = R.useWheel ? R.brake : (R.keys.down ? 1 : 0);
    var clutch = R.useWheel && !R.auto ? R.clutch : 0;

    R.pos = (R.pos + R.speed * dt) % len;
    R.x += steer * speedPct * dt * 2.2;
    R.x -= seg.curve * speedPct * speedPct * CENTRIFUGAL * dt * 2;

    R.speed += (drive(throttle, clutch, dt) + brake * BRAKE + DRAG * (throttle ? 0.2 : 1)) * dt;
    var offroad = Math.abs(R.x) > 1;
    if (offroad && R.speed > OFFROAD_MAX) R.speed += (OFFROAD_MAX - R.speed) * dt * 2;
    R.x = Math.max(-2.5, Math.min(2.5, R.x));
    R.speed = Math.max(0, Math.min(MAX_SPEED, R.speed));

    // other cars
    R.cars.forEach(function (c) {
      var old = segOf(segs, c.z);
      c.z = (c.z + c.speed * dt) % len;
      var now = segOf(segs, c.z);
      if (old !== now) { old.cars.splice(old.cars.indexOf(c), 1); now.cars.push(c); }
      // knock: same stretch of road, overlapping, and we're faster
      var gap = (c.z - (R.pos + CAM_H * CAM_DEPTH) + len) % len;
      if (gap < SEG * 1.2 && Math.abs(c.x - R.x) < 0.45 && R.speed > c.speed) {
        R.speed = c.speed * 0.6;
        R.knock = { force: c.x > R.x ? -1 : 1, until: R.t + 0.18 };
        R.x += c.x > R.x ? -0.12 : 0.12;
        R.hits++;
      }
    });

    // laps
    if (R.pos < R.lastPos) {
      if (R.lapStart && R.t - R.lapStart > 5) {
        var lap = R.t - R.lapStart;
        R.best = R.best ? Math.min(R.best, lap) : lap;
        R.lastLap = lap;
        R.lap++;
      }
      R.lapStart = R.t;
    }
    R.lastPos = R.pos;

    // forces
    var kerb = Math.abs(R.x) > 0.85 && Math.abs(R.x) <= 1.05;
    var force = -seg.curve / 5 * speedPct * 0.7;         // a right curve pulls the wheel to the left
    if (R.knock && R.t < R.knock.until) force += R.knock.force * 0.9;
    if (R.kick && R.t < R.kick.until) force += R.kick.force;
    R.ff = {
      force: Math.max(-1, Math.min(1, force)),
      spring: 0.12 + 0.5 * speedPct,
      rumble: offroad ? 0.25 + 0.5 * speedPct : kerb ? 0.15 * speedPct + 0.05 : 0,
    };
    if (R.t - R.sentAt > 0.04) { R.send(R.ff.force, R.ff.spring, R.ff.rumble); R.sentAt = R.t; }
  }

  // ---- gearbox ----

  function wheelRpm(gear) { return gear ? R.speed / MAX_SPEED * REDLINE * RATIOS[gear] / TOP : 0; }

  function torque(rpm) { return rpm > LIMIT ? 0 : 0.55 + 0.45 * Math.sin(Math.PI * Math.max(0, Math.min(1, (rpm - 1000) / 6400))); }

  // Acceleration from the engine (units/s²): positive when driving, negative as engine braking.
  function drive(throttle, clutch, dt) {
    var g = R.gear, engaged = g && R.t > R.shiftUntil ? Math.max(0, 1 - clutch * 1.15) : 0;
    var wr = wheelRpm(g);
    // engine speed: tied to the wheels when engaged, free (following the throttle) when not
    var free = IDLE + throttle * (REDLINE + 400 - IDLE);
    var target = engaged ? Math.max(IDLE, wr) * engaged + free * (1 - engaged) : free;
    R.rpm += (target - R.rpm) * Math.min(1, dt * (engaged ? 20 : 6));
    R.limiter = R.rpm > LIMIT - 100 && throttle > 0.2;
    if (R.auto && R.t > R.shiftUntil) {
      if (g < 6 && wr > UPSHIFT) shift(g + 1);
      else if (g > 1 && wr < DOWNSHIFT && wheelRpm(g - 1) < UPSHIFT - 600) shift(g - 1);
    }
    if (!engaged) return 0;
    var k = RATIOS[g] / RATIOS[3];
    if (wr > LIMIT) return -ACCEL * 0.8 * engaged;       // over-revved by a downshift: engine braking
    if (throttle < 0.05) return -ACCEL * 0.12 * k * engaged * (R.speed > 1 ? 1 : 0);
    return throttle * ACCEL * torque(R.rpm) * k * engaged;
  }

  function shift(gear, fromShifter) {
    if (gear === R.gear || gear < 0 || gear > 6) return;
    if (!R.auto && gear && gear < R.gear && wheelRpm(gear) > LIMIT + 400 && !fromShifter) {
      flash('Too fast for gear ' + gear);
      return;
    }
    R.gear = gear;
    R.shiftUntil = R.t + (R.auto ? 0.22 : 0.12);
    if (!R.auto && R.clutch < 0.6 && gear) R.kick = { force: (Math.random() < 0.5 ? -1 : 1) * 0.35, until: R.t + 0.08 };
  }

  function flash(text) { R.msg = { text: text, until: R.t + 1.6 }; }

  // ---- render ----

  function project(p, camX, camY, camZ) {
    var s = p.s;
    s.cx = p.x - camX; s.cy = p.y - camY; s.cz = p.z - camZ;
    s.scale = CAM_DEPTH / s.cz;
    s.x = Math.round(W / 2 + s.scale * s.cx * W / 2);
    s.y = Math.round(H / 2 - s.scale * s.cy * H / 2);
    s.w = Math.round(s.scale * ROAD * W / 2);
  }

  function quad(ctx, color, x1, y1, w1, x2, y2, w2) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x1 - w1, y1); ctx.lineTo(x2 - w2, y2); ctx.lineTo(x2 + w2, y2); ctx.lineTo(x1 + w1, y1);
    ctx.closePath(); ctx.fill();
  }

  function render() {
    var ctx = R.ctx, segs = R.segs, len = segs.length * SEG;
    var base = segOf(segs, R.pos), basePct = (R.pos % SEG) / SEG;
    var player = segOf(segs, R.pos + CAM_H * CAM_DEPTH), playerPct = ((R.pos + CAM_H * CAM_DEPTH) % SEG) / SEG;
    var playerY = player.p1.y + (player.p2.y - player.p1.y) * playerPct;
    var maxY = H, x = 0, dx = -(base.curve * basePct), n, seg;

    // sky and distant hills (shift with the curve)
    var sky = ctx.createLinearGradient(0, 0, 0, H / 2);
    sky.addColorStop(0, '#3d6fb6'); sky.addColorStop(1, '#a9c8e8');
    ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
    R.skyX = (R.skyX + base.curve * R.speed / MAX_SPEED * 0.6) % W;
    ctx.fillStyle = '#5f8c6a';
    for (var k = -1; k < 3; k++) {
      var ox = k * W - R.skyX;
      ctx.beginPath(); ctx.moveTo(ox, H / 2 + 20);
      for (var hx = 0; hx <= W; hx += 40) ctx.lineTo(ox + hx, H / 2 + 10 - 40 * Math.abs(Math.sin(hx / 150 + k)));
      ctx.lineTo(ox + W, H / 2 + 20); ctx.fill();
    }

    for (n = 0; n < DRAW; n++) {
      seg = segs[(base.index + n) % segs.length];
      seg.looped = seg.index < base.index;
      seg.clip = maxY;
      var camZ = R.pos - (seg.looped ? len : 0);
      project(seg.p1, R.x * ROAD - x, playerY + CAM_H, camZ);
      project(seg.p2, R.x * ROAD - x - dx, playerY + CAM_H, camZ);
      x += dx; dx += seg.curve;
      if (seg.p1.s.cz <= CAM_DEPTH || seg.p2.s.y >= seg.p1.s.y || seg.p2.s.y >= maxY) continue;
      var a = seg.p1.s, b = seg.p2.s, c = seg.color;
      ctx.fillStyle = c.grass; ctx.fillRect(0, b.y, W, a.y - b.y);
      quad(ctx, c.rumble, a.x, a.y, a.w * 1.15, b.x, b.y, b.w * 1.15);
      quad(ctx, c.road, a.x, a.y, a.w, b.x, b.y, b.w);
      if (c.lane) {
        var lw1 = a.w / 40, lw2 = b.w / 40, lx1 = a.x - a.w + 2 * a.w / LANES, lx2 = b.x - b.w + 2 * b.w / LANES;
        for (var l = 1; l < LANES; l++, lx1 += 2 * a.w / LANES, lx2 += 2 * b.w / LANES) quad(ctx, c.lane, lx1, a.y, lw1, lx2, b.y, lw2);
      }
      maxY = b.y;
    }

    // posts and cars, far to near
    for (n = DRAW - 1; n > 0; n--) {
      seg = segs[(base.index + n) % segs.length];
      var sc = seg.p1.s;
      if (!sc.scale || sc.cz <= CAM_DEPTH) continue;
      if (seg.posts) [-1.25, 1.25].forEach(function (side) {
        var px = sc.x + sc.scale * side * ROAD * W / 2, pw = Math.max(1, sc.scale * 60 * W / 2), ph = sc.scale * 900 * H / 2;
        if (sc.y - ph < seg.clip) { ctx.fillStyle = '#f2f2f2'; ctx.fillRect(px - pw / 2, sc.y - ph, pw, ph); ctx.fillStyle = '#d33'; ctx.fillRect(px - pw / 2, sc.y - ph, pw, ph * 0.2); }
      });
      seg.cars.forEach(function (car) {
        var pct = (car.z % SEG) / SEG, sx = sc.x + sc.scale * car.x * ROAD * W / 2 + 0 * pct;
        var cw = sc.scale * 620 * W / 2, ch = cw * 0.5;
        if (sc.y - ch > seg.clip) return;
        drawCar(ctx, sx, sc.y, cw, ch, car.color, 0);
      });
    }

    // the player's car
    var steerShow = R.useWheel ? Math.max(-1, Math.min(1, R.wheelDeg / STEER_DEG)) : R.keySteer;
    var bounce = R.ff.rumble ? (Math.random() - 0.5) * 6 * R.ff.rumble : 0;
    drawCar(ctx, W / 2, H - 18 + bounce, 230, 100, '#ececec', steerShow);
    hud(ctx);
  }

  function drawCar(ctx, x, y, w, h, color, steer) {
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(-w * 0.52, -h * 0.12, w * 1.04, h * 0.18);
    ctx.fillStyle = '#151515';
    ctx.fillRect(-w * 0.5, -h * 0.42, w * 0.16, h * 0.42); ctx.fillRect(w * 0.34, -h * 0.42, w * 0.16, h * 0.42);
    ctx.transform(1, 0, steer * 0.12, 1, 0, 0);
    ctx.fillStyle = color; ctx.fillRect(-w * 0.44, -h * 0.78, w * 0.88, h * 0.52);
    ctx.fillStyle = 'rgba(30,40,55,0.85)'; ctx.fillRect(-w * 0.3, -h, w * 0.6, h * 0.26);
    ctx.fillStyle = '#ff4433'; ctx.fillRect(-w * 0.42, -h * 0.66, w * 0.12, h * 0.1); ctx.fillRect(w * 0.3, -h * 0.66, w * 0.12, h * 0.1);
    ctx.restore();
  }

  function fmt(t) { if (!t) return '–'; var m = Math.floor(t / 60), s = t - m * 60; return m + ':' + (s < 10 ? '0' : '') + s.toFixed(2); }

  function hud(ctx) {
    ctx.fillStyle = 'rgba(10,14,18,0.6)'; ctx.fillRect(12, 12, 290, 160); ctx.fillRect(W - 262, 12, 250, 160);
    ctx.fillStyle = '#fff'; ctx.font = 'bold 34px Arial'; ctx.textBaseline = 'top';
    ctx.fillText(Math.round(R.speed / MAX_SPEED * 240) + ' km/h', 26, 22);
    ctx.font = 'bold 44px Arial';
    ctx.fillText(R.gear ? String(R.gear) : 'N', 236, 18);
    ctx.font = 'bold 14px Arial';
    ctx.fillStyle = R.auto ? '#9fc1ff' : '#ffb38a';
    ctx.fillText(R.auto ? 'AUTO' : 'MANUAL', 222, 66);
    // rev bar
    var rp = Math.min(1, R.rpm / LIMIT);
    ctx.fillStyle = '#222'; ctx.fillRect(26, 72, 180, 10);
    ctx.fillStyle = R.limiter ? '#ff4433' : rp > UPSHIFT / LIMIT ? '#ffb347' : '#6fe3a5';
    ctx.fillRect(26, 72, 180 * rp, 10);
    ctx.fillStyle = '#fff'; ctx.font = '18px Arial';
    ctx.fillText(Math.round(R.rpm / 100) * 100 + ' rpm', 26, 88);
    ctx.fillText('Lap ' + R.lap + '   ' + fmt(R.lapStart ? R.t - R.lapStart : 0), 26, 114);
    ctx.fillText('Best ' + fmt(R.best) + '   Last ' + fmt(R.lastLap), 26, 140);
    // what the wheel says and what we send back
    var bx = W - 250;
    ctx.fillText((R.useWheel ? 'Wheel ' + Math.round(R.wheelDeg) + '°' : 'Remote: arrows'), bx, 22);
    bar(ctx, bx, 48, 'Gas', R.useWheel ? R.throttle : (R.keys.up ? 1 : 0), '#6fe3a5');
    bar(ctx, bx, 72, 'Brake', R.useWheel ? R.brake : (R.keys.down ? 1 : 0), '#ff7a45');
    bar(ctx, bx, 96, 'Clutch', R.useWheel ? R.clutch : 0, '#9fc1ff');
    ctx.fillText('FF  pull ' + R.ff.force.toFixed(2) + '  spring ' + R.ff.spring.toFixed(2), bx, 122);
    ctx.fillText('rumble ' + R.ff.rumble.toFixed(2) + '   knocks ' + R.hits, bx, 146);
    var msg = R.msg && R.t < R.msg.until ? R.msg.text : (R.speed < 1 && R.t < 8 ? 'Press the accelerator to start' : '');
    if (msg) {
      ctx.font = 'bold 26px Arial'; ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(10,14,18,0.6)'; ctx.fillRect(W / 2 - 320, H / 2 - 80, 640, 50);
      ctx.fillStyle = '#fff'; ctx.fillText(msg, W / 2, H / 2 - 68);
      ctx.textAlign = 'left';
    }
    if (R.speed < 1 && R.t < 8) {
      ctx.font = '17px Arial'; ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(10,14,18,0.6)'; ctx.fillRect(W / 2 - 320, H / 2 - 26, 640, 34);
      ctx.fillStyle = '#fff';
      iconLine(ctx, (R.auto ? ['Automatic  ·  '] : ['Manual: ', '@shift_down', '@shift_up', ' shift, clutch optional  ·  '])
        .concat(['@view', ' auto/manual   ', '@menu', ' restart   ', '@back', ' leave']), H / 2 - 20, 22);
    }
  }

  function bar(ctx, x, y, label, v, color) {
    ctx.fillText(label, x, y);
    ctx.fillStyle = '#222'; ctx.fillRect(x + 60, y + 3, 170, 12);
    ctx.fillStyle = color; ctx.fillRect(x + 60, y + 3, 170 * v, 12);
    ctx.fillStyle = '#fff';
  }

  function frame(now) {
    if (!R) return;
    var dt = Math.min(0.05, (now - (R.last || now)) / 1000);
    R.last = now; R.t += dt;
    if (!R.useWheel) R.keySteer += ((R.keys.left ? -1 : R.keys.right ? 1 : 0) - R.keySteer) * Math.min(1, dt * 6);
    update(dt);
    render();
    R.raf = requestAnimationFrame(frame);
  }

  function reset(canvas, send) {
    var segs = buildTrack();
    R = { canvas: canvas, ctx: canvas.getContext('2d'), send: send, segs: segs, cars: addCars(segs),
      pos: 0, lastPos: 0, x: 0, speed: 0, t: 0, lap: 1, lapStart: 0, best: 0, lastLap: 0, hits: 0, skyX: 0,
      wheelDeg: 0, throttle: 0, brake: 0, useWheel: false, keySteer: 0, keys: {}, knock: null, sentAt: 0,
      ff: { force: 0, spring: 0, rumble: 0 }, raf: 0, last: 0,
      gear: 1, rpm: IDLE, clutch: 0, auto: localStorage.getItem('race.manual') !== '1', shiftUntil: 0,
      kick: null, msg: null, limiter: false, buttons: [], shifter: false };
  }

  window.Race = {
    setRoles: function (roles, buttons) { if (roles) ROLES = roles; loadGlyphs(buttons); },
    start: function (canvas, send) {
      canvas.width = W; canvas.height = H;
      reset(canvas, send);
      R.raf = requestAnimationFrame(frame);
    },
    input: function (e, range) {
      if (!R) return;
      R.useWheel = true;
      R.wheelDeg = e.wheel / 32768 * ((range || 900) / 2);
      R.throttle = (e.pedals[0] || 0) / 255;        // pedals: 0 = released, 255 = pressed
      R.brake = (e.pedals[1] || 0) / 255;
      R.clutch = (e.pedals[2] || 0) / 255;
      var now = e.buttons || [], prev = R.buttons;
      R.buttons = now;
      var pressed = function (b) { return now.indexOf(b) >= 0 && prev.indexOf(b) < 0; };
      if (pressed(ROLES.menu)) { Race.key(13, true); return; }
      if (pressed(ROLES.view)) {
        R.auto = !R.auto;
        localStorage.setItem('race.manual', R.auto ? '0' : '1');
        flash(R.auto ? 'Automatic gearbox' : 'Manual: paddles shift');
        if (R.auto && !R.gear) R.gear = 1;
      }
      if (R.auto) return;
      if (pressed(ROLES.shift_up)) shift(R.gear + 1);
      if (pressed(ROLES.shift_down)) shift(Math.max(1, R.gear - 1));
      // H-shifter: ROLES.gears are gears 1-6; no gear pressed = neutral
      var sg = 0;
      (ROLES.gears || []).forEach(function (b, i) { if (now.indexOf(b) >= 0) sg = i + 1; });
      if (sg) R.shifter = true;
      if (R.shifter && sg !== R.gear) shift(sg, true);
    },
    key: function (code, down) {
      if (!R) return;
      var map = { 37: 'left', 39: 'right', 38: 'up', 40: 'down' };
      if (map[code]) R.keys[map[code]] = down;
      if (code === 13 && down) {
        var c = R.canvas, s = R.send, w = R.useWheel, d = R.wheelDeg, b = R.buttons, sh = R.shifter;
        cancelAnimationFrame(R.raf); reset(c, s);
        R.useWheel = w; R.wheelDeg = d; R.buttons = b; R.shifter = sh;
        R.raf = requestAnimationFrame(frame);
      }
    },
    stop: function () {
      if (!R) return;
      cancelAnimationFrame(R.raf);
      R.send(0, 0, 0);
      R = null;
    },
  };
})();
