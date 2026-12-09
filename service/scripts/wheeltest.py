#!/usr/bin/env python3
"""Wheel test for the Wheel Forwarder app: live input, test effects and the race's forces.

Wheels are described in PROFILES below (only the Logitech G923 for Xbox so far; see the README's
"Adding a wheel"). Forwarding to the PC doesn't need a profile; the test and the race do.

Takes the wheel back from the PC for the duration (a fresh /tmp/usbforward/pause makes usbipd.py
let go and refuse the PC; the file is refreshed every 2 s, so a crash ends the pause within
seconds), then reports the wheel's input and plays force-feedback effects through Logitech's
HID++ feature 0x8123 (the same protocol as Linux's hid-logitech-hidpp G920/G923 support).

JSON lines: events on stdout, commands on stdin.
  events:   {"event": "status"|"ready"|"input"|"ff"|"error"|"end", ...}
  commands: {"cmd": "ff", "effect": "left"|"right"|"rumble"|"spring"|"stop", "strength": 0-100}
            {"cmd": "game", "force": -1..1, "spring": 0..1, "rumble": 0..1}   (continuous; see GameForces)
            {"cmd": "gameover"}   {"cmd": "rate", "hz": 60}   {"cmd": "quit"}
"""
import ctypes, json, os, queue, signal, struct, sys, threading, time

SYS = '/sys/bus/usb/devices'
STATE_DIR = '/tmp/usbforward'
PAUSE = STATE_DIR + '/pause'
MAX_STRENGTH = 50                              # % of full force, whatever the app asks


def parse_g923(r):
    """G923 in PC mode, input report 1 (11 bytes): hat (4 bits) and 23 buttons, 16-bit steering
    centred on 32768, then accelerator, brake and clutch (8 bits each, 255 = released)."""
    if r[:1] != b'\x01' or len(r) < 11:
        return None
    bits = int.from_bytes(r[1:5], 'little')
    hat = bits & 0xF
    return {'wheel': struct.unpack_from('<H', r, 5)[0] - 32768,
            'pedals': [255 - v for v in r[7:10]],        # 0 = released, 255 = pressed
            'buttons': [i + 1 for i in range(23) if bits >> (4 + i) & 1],
            'hat': hat if hat < 8 else None}


# Everything the test and the race need to know about a wheel. To add one, see the README.
#   ids       vid:pid the test works with; switch: how to get there from another mode
#   iface, ep_in, ep_out   the interface the test claims and its interrupt endpoints
#   parse     input report -> {wheel: -32768..32767, pedals: [0..255], buttons: [numbers], hat: 0-7|None}
#   ff        force-feedback driver ('hidpp') or None; ff_left: the sign of a force that turns it left
#   pedals    names, in the order parse returns them
#   buttons   number -> [name, glyph file in app/glyphs/ or None]
#   roles     which buttons the app and the race use
PROFILES = [{
    'name': 'Logitech G923 (Xbox and PC)',
    'ids': ['046d:c26e'],
    'switch': {'from': '046d:c26d', 'ep': 0x01, 'data': '0f00010142'},   # Xbox -> PC mode (untested, from the G920)
    'iface': 0, 'ep_in': 0x81, 'ep_out': 0x01,
    'parse': parse_g923,
    'ff': 'hidpp', 'ff_left': 1,                     # measured: a positive force turns it left
    'range': 900,
    'pedals': ['Accelerator', 'Brake', 'Clutch'],
    'buttons': {1: ['A', 'cross'], 2: ['B', 'circle'], 3: ['X', 'square'], 4: ['Y', 'triangle'],
                5: ['Right paddle', 'r1'], 6: ['Left paddle', 'l1'], 7: ['Menu', 'options'], 8: ['View', 'share'],
                9: ['RSB', 'r3'], 10: ['LSB', 'l3'], 11: ['Xbox', 'home'],
                12: ['Gear 1', None], 13: ['Gear 2', None], 14: ['Gear 3', None], 15: ['Gear 4', None],
                16: ['Gear 5', None], 17: ['Gear 6', None], 18: ['Reverse', None],
                19: ['+', 'plus'], 20: ['−', 'minus'], 21: ['Dial →', 'dial-cw'], 22: ['Dial ←', 'dial-ccw'],
                23: ['Dial press', 'dial-press']},
    'roles': {'ok': 1, 'back': 2, 'shift_up': 5, 'shift_down': 6, 'menu': 7, 'view': 8,
              'gears': [12, 13, 14, 15, 16, 17]},
}]

libc = ctypes.CDLL(None, use_errno=True)
libc.ioctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_void_p]
BULK = 0xC0185502                              # _IOWR('U', 2, usbdevfs_bulktransfer), 64-bit
DISCONNECT_CLAIM = (2 << 30) | (264 << 16) | (0x55 << 8) | 27
RELEASE = (2 << 30) | (4 << 16) | (0x55 << 8) | 16
USBDEVFS_IOCTL = (3 << 30) | (16 << 16) | (0x55 << 8) | 18
CONNECT = (0x55 << 8) | 23

# HID++ force feedback (feature 0x8123); function numbers include the software id 1
FF_GET_INFO, FF_RESET_ALL, FF_DOWNLOAD = 0x01, 0x11, 0x21
FF_GET_APERTURE, FF_GET_GAINS, FF_SET_GAINS = 0x51, 0x71, 0x81
EFFECT_CONSTANT, EFFECT_SINE, EFFECT_SPRING, AUTOSTART = 0x00, 0x01, 0x06, 0x80

out_lock = threading.Lock()


def emit(event, **kv):
    kv['event'] = event
    with out_lock:
        sys.stdout.write(json.dumps(kv) + '\n')
        sys.stdout.flush()


def rd(path):
    with open(path) as f:
        return f.read().strip()


def find_wheel():
    """The first plugged-in wheel with a profile: (busid, 'vid:pid', node, profile, needs_switch)."""
    for busid in sorted(os.listdir(SYS)):
        if ':' in busid or busid.startswith('usb'):
            continue
        p = os.path.join(SYS, busid)
        try:
            vp = '%s:%s' % (rd(p + '/idVendor'), rd(p + '/idProduct'))
            node = '/dev/bus/usb/%03d/%03d' % (int(rd(p + '/busnum')), int(rd(p + '/devnum')))
        except OSError:
            continue
        for prof in PROFILES:
            if vp in prof['ids']:
                return busid, vp, node, prof, False
            if prof.get('switch') and vp == prof['switch']['from']:
                return busid, vp, node, prof, True
    return None


def public(prof):
    """What the app needs to know about the profile."""
    return {k: prof[k] for k in ('name', 'pedals', 'buttons', 'roles', 'range')}


class Pause(threading.Thread):
    """Keep the pause file fresh while the test runs."""
    def __init__(self):
        super().__init__(daemon=True)
        self.stop = threading.Event()

    def run(self):
        os.makedirs(STATE_DIR, exist_ok=True)
        while not self.stop.is_set():
            with open(PAUSE, 'w') as f:
                f.write(str(os.getpid()))
            self.stop.wait(2)
        try:
            os.unlink(PAUSE)
        except OSError:
            pass


class Wheel:
    def __init__(self, node, prof):
        self.prof, self.iface = prof, prof['iface']
        self.fd = os.open(node, os.O_RDWR)
        arg = ctypes.create_string_buffer(struct.pack('II256s', self.iface, 0, b''), 264)
        if libc.ioctl(self.fd, DISCONNECT_CLAIM, arg) < 0:
            raise OSError(ctypes.get_errno(), 'could not take the wheel: ' + os.strerror(ctypes.get_errno()))
        self.replies = queue.Queue()
        self.alive = True
        self.last = None
        self.gap = 1 / 30                               # input events at most 30 a second (60 in the race)
        self.lock = threading.Lock()                    # one HID++ exchange at a time
        self.reader = threading.Thread(target=self.read_loop, daemon=True)
        self.reader.start()

    def xfer(self, ep, data, timeout_ms):
        n = data if isinstance(data, int) else len(data)
        buf = ctypes.create_string_buffer(b'' if isinstance(data, int) else data, max(n, 1))
        arg = ctypes.create_string_buffer(struct.pack('IIIxxxxQ', ep, n, timeout_ms, ctypes.addressof(buf)), 24)
        r = libc.ioctl(self.fd, BULK, arg)
        if r < 0:
            return -ctypes.get_errno()
        return buf.raw[:r]

    def read_loop(self):
        sent = 0
        while self.alive:
            r = self.xfer(self.prof['ep_in'], 64, 200)
            if isinstance(r, int):
                if r in (-19, -108):                    # ENODEV, ESHUTDOWN: unplugged
                    emit('error', text='The wheel was unplugged.')
                    self.alive = False
                continue
            if self.prof['ff'] == 'hidpp' and r[:1] in (b'\x11', b'\x12'):
                self.replies.put(r)                     # HID++ replies share the input endpoint
                continue
            state = self.prof['parse'](r)
            if state:
                self.last = state
                if time.time() - sent > self.gap:
                    emit('input', **state)
                    sent = time.time()

    def hidpp(self, feature, function, params=b'', timeout=1.0):
        with self.lock:
            return self._hidpp(feature, function, params, timeout)

    def _hidpp(self, feature, function, params, timeout):
        rid, size = (0x11, 20) if len(params) <= 16 else (0x12, 64)
        while not self.replies.empty():
            self.replies.get_nowait()
        msg = (bytes([rid, 0xff, feature, function]) + bytes(params)).ljust(size, b'\0')
        w = self.xfer(self.prof['ep_out'], msg, 500)
        if isinstance(w, int):
            raise OSError(-w, 'HID++ send failed: ' + os.strerror(-w))
        end = time.time() + timeout
        while time.time() < end:
            try:
                r = self.replies.get(timeout=max(0.01, end - time.time()))
            except queue.Empty:
                break
            if r[2] == feature and r[3] == function:
                return r[4:]
            if r[2] == 0xff and r[3] == feature:
                raise OSError(0, 'HID++ error 0x%02x' % r[5])
        raise OSError(0, 'no HID++ reply')

    def close(self):
        self.alive = False
        self.reader.join(1)
        libc.ioctl(self.fd, RELEASE, ctypes.byref(ctypes.c_uint(self.iface)))
        arg = ctypes.create_string_buffer(struct.pack('iiQ', self.iface, CONNECT, 0), 16)
        libc.ioctl(self.fd, USBDEVFS_IOCTL, arg)        # give it back to the TV's HID driver
        os.close(self.fd)


def s16(v):
    return struct.pack('>h', max(-32767, min(32767, int(v))))


def u16(v):
    return struct.pack('>H', max(0, min(65535, int(v))))


class HidppForceFeedback:
    """Logitech HID++ feature 0x8123 (G920, G923), as in Linux's hid-logitech-hidpp. A driver for
    another wheel needs the same methods: play, download (or set_game), *_params, range, slots, close."""

    def __init__(self, wheel):
        self.w = wheel
        self.left = wheel.prof.get('ff_left', 1)
        self.idx = wheel.hidpp(0x00, 0x01, b'\x81\x23')[0]   # root: getFeature(0x8123)
        if not self.idx:
            raise OSError(0, 'this wheel has no force feedback feature')
        self.slots = wheel.hidpp(self.idx, FF_GET_INFO)[0]
        wheel.hidpp(self.idx, FF_RESET_ALL)
        self.range = struct.unpack('>H', wheel.hidpp(self.idx, FF_GET_APERTURE)[:2])[0]
        self.gains = wheel.hidpp(self.idx, FF_GET_GAINS)[:4]
        if self.gains[:2] == b'\0\0':                    # G HUB left it at zero: make the test felt
            wheel.hidpp(self.idx, FF_SET_GAINS, b'\xff\xff\x00\x00')

    @staticmethod
    def spring_params(slot, s, flags=AUTOSTART):
        m = int(65535 * s)
        sat, coeff = struct.pack('BB', m >> 9, (m >> 1) & 255), struct.pack('BB', m >> 11, (m >> 3) & 255)
        return bytes([slot, EFFECT_SPRING | flags]) + u16(0) + u16(0) + sat + coeff + bytes(4) + coeff + sat

    @staticmethod
    def constant_params(slot, force, length=0):
        return bytes([slot, EFFECT_CONSTANT | AUTOSTART]) + u16(length) + u16(0) + s16(force) + bytes(6)

    @staticmethod
    def sine_params(slot, magnitude, period_ms, length=0):
        return (bytes([slot, EFFECT_SINE | AUTOSTART]) + u16(length) + u16(0) + u16(magnitude) + s16(0)
                + u16(period_ms) + u16(0) + bytes(6))

    def download(self, params):
        """Upload an effect (slot 0 = a new one, else replace that slot in place); returns its slot."""
        return self.w.hidpp(self.idx, FF_DOWNLOAD, params)[0]

    def play(self, effect, strength):
        s = max(0, min(MAX_STRENGTH, strength)) / 100.0
        self.w.hidpp(self.idx, FF_RESET_ALL)             # one effect at a time
        if effect == 'stop':
            return
        if effect in ('left', 'right'):
            p = self.constant_params(0, 32767 * s * (self.left if effect == 'left' else -self.left), 300)
        elif effect == 'rumble':
            p = self.sine_params(0, 32767 * s, 70, 1000)
        elif effect == 'spring':
            p = self.spring_params(0, s)
        else:
            raise ValueError('unknown effect ' + effect)
        self.w.hidpp(self.idx, FF_DOWNLOAD, p)

    def close(self):
        try:
            self.w.hidpp(self.idx, FF_RESET_ALL)
            self.w.hidpp(self.idx, FF_SET_GAINS, self.gains)
        except OSError:
            pass


class GameForces(threading.Thread):
    """Continuous forces for the race: a centering spring, a constant force (curves, knocks) and a
    sine rumble (off the road), each kept in one slot and replaced in place when the game's value
    changes, at most 25 times a second. If the game stops sending for 1 s, everything goes to zero.
    Game values: force -1..1 (positive turns the wheel right), spring 0..1, rumble 0..1; all scaled
    to MAX_STRENGTH."""

    def __init__(self, ff):
        super().__init__(daemon=True)
        self.ff = ff
        self.target = {'force': 0.0, 'spring': 0.0, 'rumble': 0.0}
        self.sent, self.slot = {}, {}
        self.at = 0.0
        self.stop = threading.Event()
        self.errors = 0

    def set(self, force=0.0, spring=0.0, rumble=0.0):
        clamp = lambda v, lo: max(lo, min(1.0, float(v)))
        self.target = {'force': clamp(force, -1.0), 'spring': clamp(spring, 0.0), 'rumble': clamp(rumble, 0.0)}
        self.at = time.time()

    def params(self, key, v, slot):
        k = MAX_STRENGTH / 100.0
        if key == 'force':                              # game: positive = right
            return self.ff.constant_params(slot, -self.ff.left * 32767 * k * v)
        if key == 'spring':
            return self.ff.spring_params(slot, k * v)
        return self.ff.sine_params(slot, 32767 * k * v, 45)

    def run(self):
        while not self.stop.wait(0.04):
            target = self.target if time.time() - self.at < 1.0 else {k: 0.0 for k in self.target}
            for key, v in target.items():
                if key in self.sent and abs(self.sent[key] - v) < 0.01:
                    continue
                try:
                    self.slot[key] = self.ff.download(self.params(key, v, self.slot.get(key, 0)))
                    self.sent[key] = v
                except OSError as e:
                    self.errors += 1
                    if self.errors <= 3:
                        emit('ff', effect='game', ok=False, error=str(e))

    def end(self):
        self.stop.set()
        self.join(1)


def wait_for_server_release():
    """usbipd.py ends the PC's session within ~0.5 s of the pause; wait for it to say so."""
    end = time.time() + 5
    while time.time() < end:
        try:
            with open(STATE_DIR + '/status.json') as f:
                if json.load(f).get('state') != 'attached':
                    return
        except (OSError, ValueError):
            return
        time.sleep(0.2)


def main():
    pause = Pause()
    pause.start()
    wheel = ff = None
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *a: stop.set())
    try:
        emit('status', text='Taking the wheel from the PC…')
        time.sleep(0.3)
        wait_for_server_release()
        found = find_wheel()
        if not found:
            emit('error', text='No supported wheel is plugged into the TV.')
            return
        busid, vp, node, prof, needs_switch = found
        if needs_switch:
            emit('status', text='Switching the wheel to the mode the test uses…')
            w = Wheel(node, dict(prof, ff=None))
            w.xfer(prof['switch']['ep'], bytes.fromhex(prof['switch']['data']), 500)
            w.close()
            end = time.time() + 6
            while time.time() < end:
                time.sleep(0.5)
                found = find_wheel()
                if found and not found[4]:
                    break
            if not found or found[4]:
                emit('error', text='The wheel did not switch to the mode the test uses (%s).' % ', '.join(prof['ids']))
                return
            time.sleep(1)
            busid, vp, node, prof, _ = found
        wheel = Wheel(node, prof)
        if prof['ff'] == 'hidpp':
            try:
                ff = HidppForceFeedback(wheel)
            except OSError as e:
                emit('status', text='Force feedback unavailable: %s' % e)
        info = public(prof)
        if ff:
            info['range'] = ff.range
        emit('ready', id=vp, busid=busid, ff=bool(ff), range=info['range'], slots=ff.slots if ff else None,
             profile=info)
        if wheel.last:
            emit('input', **wheel.last)

        cmds = queue.Queue()
        game = None

        def read_stdin():
            for line in sys.stdin:
                try:
                    cmds.put(json.loads(line))
                except ValueError:
                    pass
            cmds.put({'cmd': 'quit'})
        threading.Thread(target=read_stdin, daemon=True).start()

        while not stop.is_set() and wheel.alive:
            try:
                c = cmds.get(timeout=0.5)
            except queue.Empty:
                continue
            if c.get('cmd') == 'quit':
                break
            if c.get('cmd') == 'rate':
                wheel.gap = 1.0 / max(5, min(120, int(c.get('hz', 30))))
                continue
            if c.get('cmd') == 'game':
                if ff and not game:
                    ff.w.hidpp(ff.idx, FF_RESET_ALL)
                    game = GameForces(ff)
                    game.start()
                if game:
                    game.set(c.get('force', 0), c.get('spring', 0), c.get('rumble', 0))
                continue
            if c.get('cmd') == 'gameover' and game:
                game.end()
                game = None
                ff.w.hidpp(ff.idx, FF_RESET_ALL)
                continue
            if c.get('cmd') == 'ff':
                if game:
                    game.end()
                    game = None
                if not ff:
                    emit('ff', effect=c.get('effect'), ok=False, error='no force feedback')
                    continue
                try:
                    ff.play(c.get('effect', 'stop'), int(c.get('strength', 30)))
                    emit('ff', effect=c.get('effect'), ok=True)
                except (OSError, ValueError) as e:
                    emit('ff', effect=c.get('effect'), ok=False, error=str(e))
    except OSError as e:
        emit('error', text=str(e))
    finally:
        try:
            if game:
                game.end()
        except NameError:
            pass
        if ff:
            ff.close()
        if wheel:
            wheel.close()
        pause.stop.set()
        pause.join(3)
        emit('end')


if __name__ == '__main__':
    main()
