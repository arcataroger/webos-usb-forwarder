#!/usr/bin/env python3
"""A small USB/IP server that runs in user space (Linux usbfs), for sharing one USB device over the
network. Written for an LG webOS TV, whose kernel has no usbip-host module: the wheel is plugged
into the TV and the PC attaches it with any standard USB/IP client (usbip-win2 on Windows, `usbip
attach` on Linux), which then sees it as locally plugged in, with its own drivers.

Protocol: https://docs.kernel.org/usb/usbip_protocol.html (all fields big-endian).
Device access: usbfs (/dev/bus/usb/BBB/DDD), asynchronous URBs (SUBMITURB / REAPURBNDELAY).

Usage: usbipd.py --device 046d:c26d --allow 192.168.1.20 [--port 3240] [--realtime 10] [-v]
       usbipd.py --config config.json
"""
import argparse, ctypes, errno, json, os, select, socket, struct, sys, time

SYS = '/sys/bus/usb/devices'
VERSION = 0x0111
OP_REQ_DEVLIST, OP_REP_DEVLIST = 0x8005, 0x0005
OP_REQ_IMPORT, OP_REP_IMPORT = 0x8003, 0x0003
CMD_SUBMIT, CMD_UNLINK, RET_SUBMIT, RET_UNLINK = 1, 2, 3, 4
DIR_OUT, DIR_IN = 0, 1
URB_SHORT_NOT_OK, URB_ZERO_PACKET = 0x01, 0x40            # same bits in usbip and usbfs
SPEEDS = {'1.5': 1, '12': 2, '480': 3, '5000': 5, '10000': 6, '20000': 6}
TYPES = {'Control': 2, 'Isoc': 0, 'Interrupt': 1, 'Bulk': 3}  # usbfs URB types


class Urb(ctypes.Structure):
    _fields_ = [('type', ctypes.c_ubyte), ('endpoint', ctypes.c_ubyte), ('status', ctypes.c_int),
                ('flags', ctypes.c_uint), ('buffer', ctypes.c_void_p), ('buffer_length', ctypes.c_int),
                ('actual_length', ctypes.c_int), ('start_frame', ctypes.c_int),
                ('number_of_packets', ctypes.c_int), ('error_count', ctypes.c_int),
                ('signr', ctypes.c_uint), ('usercontext', ctypes.c_void_p)]


def _ioc(d, nr, size):
    return (d << 30) | (size << 16) | (ord('U') << 8) | nr


_R, _W = 2, 1                                              # _IOR / _IOW directions
SUBMITURB = _ioc(_R, 10, ctypes.sizeof(Urb))
DISCARDURB = _ioc(0, 11, 0)
REAPURBNDELAY = _ioc(_W, 13, ctypes.sizeof(ctypes.c_void_p))
SETINTERFACE = _ioc(_R, 4, 8)
SETCONFIGURATION = _ioc(_R, 5, 4)
CLAIMINTERFACE = _ioc(_R, 15, 4)
RELEASEINTERFACE = _ioc(_R, 16, 4)
RESET = _ioc(0, 20, 0)
CLEAR_HALT = _ioc(_R, 21, 4)
DISCONNECT_CLAIM = _ioc(_R, 27, 264)                       # struct usbdevfs_disconnect_claim
USBDEVFS_IOCTL = _ioc(3, 18, 16)                           # struct usbdevfs_ioctl (64-bit)
CONNECT = _ioc(0, 23, 0)

libc = ctypes.CDLL(None, use_errno=True)
libc.ioctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_void_p]
libc.ioctl.restype = ctypes.c_int

VERBOSE = False
LISTEN = None            # the server socket, watched during a session too
WAITING = []             # an accepted connection that ends the current session (the client came back)

# Settings, from --config (JSON, re-read when it changes) or the command line:
# enabled, allow (client IPs), devices (vid:pid or bus ids), realtime (priority), port.
CONF = {'enabled': True, 'allow': [], 'devices': [], 'realtime': 0, 'port': 3240}
CONFIG_PATH = None
STATE_DIR = '/tmp/usbforward'   # status.json (for the app), pause (a test owns the device while fresh)
PAUSE_FRESH_S = 6
STATUS = {'state': 'starting', 'client': None, 'since': 0, 'refused': [], 'device': None}
_conf_mtime = None


def log(*a):
    print(time.strftime('%H:%M:%S'), *a, flush=True)


def ioctl(fd, req, arg=None):
    """libc ioctl on a real address (usbfs keeps the URB pointer, so Python's copying fcntl.ioctl won't do).
    Returns 0, or -errno."""
    r = libc.ioctl(fd, req, arg)
    return -ctypes.get_errno() if r < 0 else r


def ioctl_uint(fd, req, value):
    v = ctypes.c_uint(value)
    return ioctl(fd, req, ctypes.addressof(v))


# ---- devices (sysfs) ----

def sysread(path, default=''):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return default


class Device:
    def __init__(self, busid):
        self.busid = busid
        p = os.path.join(SYS, busid)
        self.path = os.path.realpath(p)
        g = lambda n, base=16: int(sysread(os.path.join(p, n), '0') or '0', base)
        self.busnum, self.devnum = g('busnum', 10), g('devnum', 10)
        self.speed = SPEEDS.get(sysread(os.path.join(p, 'speed')), 0)
        self.vid, self.pid, self.bcd = g('idVendor'), g('idProduct'), g('bcdDevice')
        self.cls, self.subcls, self.proto = g('bDeviceClass'), g('bDeviceSubClass'), g('bDeviceProtocol')
        self.config, self.nconfigs = g('bConfigurationValue', 10), g('bNumConfigurations', 10)
        self.interfaces, self.ep_types = [], {}
        for name in sorted(os.listdir(p)):
            if not name.startswith(busid + ':'):
                continue
            q = os.path.join(p, name)
            self.interfaces.append((g(name + '/bInterfaceNumber'), g(name + '/bInterfaceClass'),
                                    g(name + '/bInterfaceSubClass'), g(name + '/bInterfaceProtocol'),
                                    os.path.basename(os.path.realpath(os.path.join(q, 'driver')))
                                    if os.path.exists(os.path.join(q, 'driver')) else None))
            for ep in os.listdir(q):
                if ep.startswith('ep_'):
                    self.ep_types[int(ep[3:], 16)] = TYPES.get(sysread(os.path.join(q, ep, 'type')), 3)

    @property
    def node(self):
        return '/dev/bus/usb/%03d/%03d' % (self.busnum, self.devnum)

    def wire(self, with_interfaces):
        b = struct.pack('>256s32sIIIHHHBBBBBB', self.path.encode(), self.busid.encode(),
                        self.busnum, self.devnum, self.speed, self.vid, self.pid, self.bcd,
                        self.cls, self.subcls, self.proto, self.config, self.nconfigs,
                        len(self.interfaces))
        if with_interfaces:
            for _, c, s, pr, _d in self.interfaces:
                b += struct.pack('>BBBx', c, s, pr)
        return b


def find_devices(specs):
    """Devices matching any of the specs, each 'vid:pid' or a bus id like '1-1' (never hubs)."""
    out = []
    for busid in sorted(os.listdir(SYS)):
        if ':' in busid or busid.startswith('usb'):
            continue
        p = os.path.join(SYS, busid)
        vp = '%s:%s' % (sysread(p + '/idVendor'), sysread(p + '/idProduct'))
        if (vp in specs or busid in specs) and sysread(p + '/bDeviceClass') != '09':
            out.append(Device(busid))
    return out


# ---- the URB session ----

class Session:
    def __init__(self, sock, dev, ip=None):
        self.sock, self.dev, self.ip = sock, dev, ip
        self.fd = os.open(dev.node, os.O_RDWR)
        self.claimed = []
        self.taken = []          # interfaces we took from a driver on this machine (given back at the end)
        self.claim_all()
        self.pending = {}        # seqnum -> (urb, buffer, direction, is_control)
        self.by_addr = {}        # address of the Urb -> seqnum
        self.unlinked = {}       # seqnum of an URB being discarded -> seqnum of the CMD_UNLINK
        self.rx = bytearray()
        self.stats = {'in': 0, 'out': 0, 'ctrl': 0, 't': time.time()}
        self.totals = {'in': 0, 'out': 0, 'ctrl': 0}

    def claim_all(self):
        for num, *_rest, driver in self.dev.interfaces:
            if driver:
                # Take it from the local driver (the TV's usbhid, once a wheel is in PC mode)
                arg = struct.pack('II256s', num, 0, b'')
                buf = ctypes.create_string_buffer(arg, len(arg))
                r = ioctl(self.fd, DISCONNECT_CLAIM, ctypes.addressof(buf))
                if r == 0:
                    log('took interface %d from the driver %s' % (num, driver))
                    if num not in self.taken:
                        self.taken.append(num)
            else:
                r = ioctl_uint(self.fd, CLAIMINTERFACE, num)
            if r < 0:
                log('could not claim interface %d: %s' % (num, os.strerror(-r)))
            else:
                self.claimed.append(num)

    def release_all(self):
        for num in self.claimed:
            ioctl_uint(self.fd, RELEASEINTERFACE, num)
        self.claimed = []
        try:
            self.dev = Device(self.dev.busid)  # drivers changed
        except OSError:
            pass                               # unplugged

    def give_back(self):
        """Let this machine's drivers have the interfaces we took from them."""
        for num in self.taken:
            arg = struct.pack('iiQ', num, CONNECT, 0)
            buf = ctypes.create_string_buffer(arg, len(arg))
            ioctl(self.fd, USBDEVFS_IOCTL, ctypes.addressof(buf))
        self.taken = []

    def run(self):
        poller = select.poll()
        poller.register(self.sock, select.POLLIN)
        poller.register(self.fd, select.POLLOUT)          # usbfs: writable = URBs ready to reap
        poller.register(LISTEN, select.POLLIN)
        checked = time.time()
        while True:
            if time.time() - checked > 0.5:
                checked = time.time()
                why = session_must_end(self.ip)
                if why:
                    log('ending the session: %s' % why)
                    return
            for fd, ev in poller.poll(500):
                if fd == LISTEN.fileno():
                    # A client reconnecting means the old connection is dead (a PC that rebooted
                    # without closing it): the newest connection wins.
                    got = accept()
                    if got:
                        log('a new connection from the client; ending the old one')
                        WAITING.append(got)
                        return
                    continue
                if fd == self.fd:
                    if ev & (select.POLLERR | select.POLLHUP):
                        log('the device went away')
                        return
                    self.reap()
                else:
                    d = self.sock.recv(65536)
                    if not d:
                        log('the client disconnected')
                        return
                    self.rx += d
                    self.parse()
            if time.time() - self.stats['t'] > 10:
                s = self.stats
                for k in self.totals:
                    self.totals[k] += s[k]
                if VERBOSE:
                    log('last 10 s: %d in, %d out, %d control; %d pending' % (s['in'], s['out'], s['ctrl'], len(self.pending)))
                write_status(traffic={'in': s['in'], 'out': s['out'], 'control': s['ctrl'], 'seconds': 10})
                self.stats = {'in': 0, 'out': 0, 'ctrl': 0, 't': time.time()}

    def parse(self):
        while len(self.rx) >= 48:
            cmd, seq, devid, direction, ep = struct.unpack_from('>IIIII', self.rx, 0)
            if cmd == CMD_SUBMIT:
                flags, length, _start, npk, _interval = struct.unpack_from('>IiiiI', self.rx, 20)
                setup = bytes(self.rx[40:48])
                need = 48 + (length if direction == DIR_OUT else 0)
                if 0 < npk < 0x7fffffff:
                    need += 16 * npk                          # ISO descriptors (unsupported, skipped)
                if len(self.rx) < need:
                    return
                data = bytes(self.rx[48:48 + (length if direction == DIR_OUT else 0)])
                del self.rx[:need]
                if 0 < npk < 0x7fffffff:
                    self.ret_submit(seq, -errno.EINVAL)
                    continue
                self.submit(seq, direction, ep, flags, length, setup, data)
            elif cmd == CMD_UNLINK:
                (target,) = struct.unpack_from('>I', self.rx, 20)
                del self.rx[:48]
                self.unlink(seq, target)
            else:
                raise ConnectionError('unknown command %d' % cmd)

    # -- submit --

    def submit(self, seq, direction, ep, flags, length, setup, data):
        urb = Urb()
        if ep == 0:
            self.stats['ctrl'] += 1
            rt, req, value, index, wlen = struct.unpack('<BBHHH', setup)
            done = self.intercept(rt, req, value, index)
            if done is not None:
                if VERBOSE:
                    log('control %02x %02x %04x %04x handled here: %d' % (rt, req, value, index, done))
                self.ret_submit(seq, done)
                return
            buf = ctypes.create_string_buffer(setup + (data if direction == DIR_OUT else b'\0' * wlen), 8 + wlen)
            urb.type, urb.endpoint, urb.buffer_length = 2, 0, 8 + wlen
        else:
            addr = ep | (0x80 if direction == DIR_IN else 0)
            t = self.dev.ep_types.get(addr, 3)
            if t == 0:
                self.ret_submit(seq, -errno.EINVAL)
                return
            buf = ctypes.create_string_buffer(data if direction == DIR_OUT else b'', max(length, 1))
            urb.type, urb.endpoint, urb.buffer_length = t, addr, length
            self.stats['in' if direction == DIR_IN else 'out'] += 1
        urb.buffer = ctypes.addressof(buf)
        urb.flags = flags & (URB_SHORT_NOT_OK | URB_ZERO_PACKET) if direction == DIR_IN or ep else 0
        urb.usercontext = seq
        r = ioctl(self.fd, SUBMITURB, ctypes.addressof(urb))
        if r < 0:
            if VERBOSE:
                log('submit ep %02x failed: %s' % (urb.endpoint, os.strerror(-r)))
            self.ret_submit(seq, r)
            return
        self.pending[seq] = (urb, buf, direction, ep == 0)
        self.by_addr[ctypes.addressof(urb)] = seq

    def intercept(self, rt, req, value, index):
        """Requests that must go through usbfs's own calls, not the wire (as Linux's usbip-host does).
        Returns a status, or None to send the request to the device."""
        if rt == 0x00 and req == 9:                           # SET_CONFIGURATION
            if value == self.dev.config:
                return 0
            self.release_all()
            r = ioctl_uint(self.fd, SETCONFIGURATION, value)
            self.dev = Device(self.dev.busid)
            self.claim_all()
            return min(r, 0)
        if rt == 0x01 and req == 11:                          # SET_INTERFACE
            v = (ctypes.c_uint * 2)(index, value)
            return min(ioctl(self.fd, SETINTERFACE, ctypes.addressof(v)), 0)
        if rt == 0x02 and req == 1 and value == 0:            # CLEAR_FEATURE(ENDPOINT_HALT)
            return min(ioctl_uint(self.fd, CLEAR_HALT, index), 0)
        if rt == 0x23 and req == 3 and value == 4:            # SET_FEATURE(PORT_RESET) from the client's hub
            log('reset requested by the client')
            self.release_all()
            r = ioctl(self.fd, RESET)
            self.claim_all()
            return min(r, 0)
        return None

    # -- unlink --

    def unlink(self, seq, target):
        if target in self.pending:
            urb = self.pending[target][0]
            r = ioctl(self.fd, DISCARDURB, ctypes.addressof(urb))
            self.unlinked[target] = seq
            if r < 0 and VERBOSE:
                log('discard %d: %s (it completed first)' % (target, os.strerror(-r)))
        else:
            self.ret_unlink(seq, 0)                            # already answered

    # -- completions --

    def reap(self):
        while True:
            p = ctypes.c_void_p()
            r = ioctl(self.fd, REAPURBNDELAY, ctypes.addressof(p))
            if r == -errno.EAGAIN:
                return
            if r < 0:
                raise ConnectionError('reap: ' + os.strerror(-r))
            seq = self.by_addr.pop(p.value)
            urb, buf, direction, is_control = self.pending.pop(seq)
            status, actual = urb.status, urb.actual_length
            unlink_seq = self.unlinked.pop(seq, None)
            if unlink_seq is not None and status in (-errno.ENOENT, -errno.ECONNRESET):
                self.ret_unlink(unlink_seq, -errno.ECONNRESET)
                continue
            data = b''
            if direction == DIR_IN and actual > 0:
                off = 8 if is_control else 0
                data = ctypes.string_at(ctypes.addressof(buf) + off, actual)
            self.ret_submit(seq, status, actual, data)
            if unlink_seq is not None:
                self.ret_unlink(unlink_seq, 0)
            if status in (-errno.ENODEV, -errno.ESHUTDOWN):
                raise ConnectionError('the device went away')

    def ret_submit(self, seq, status, actual=0, data=b''):
        self.sock.sendall(struct.pack('>IIIIIiiiii8x', RET_SUBMIT, seq, 0, 0, 0, status, actual, 0, 0, 0) + data)

    def ret_unlink(self, seq, status):
        self.sock.sendall(struct.pack('>IIIIIi24x', RET_UNLINK, seq, 0, 0, 0, status))

    def close(self):
        for urb, *_ in list(self.pending.values()):
            ioctl(self.fd, DISCARDURB, ctypes.addressof(urb))
        t0 = time.time()
        while self.pending and time.time() - t0 < 2:
            p = ctypes.c_void_p()
            if ioctl(self.fd, REAPURBNDELAY, ctypes.addressof(p)) < 0:
                time.sleep(0.01)
                continue
            self.pending.pop(self.by_addr.pop(p.value, None), None)
        self.release_all()
        self.give_back()
        os.close(self.fd)


# ---- the TCP side ----

def recv_exact(sock, n):
    b = b''
    while len(b) < n:
        d = sock.recv(n - len(b))
        if not d:
            raise ConnectionError('closed during the handshake')
        b += d
    return b


def serve_client(sock, specs, ip=None):
    version, code, _status = struct.unpack('>HHI', recv_exact(sock, 8))
    if code == OP_REQ_DEVLIST:
        devs = [] if paused() else find_devices(specs)
        log('device list asked: %d device(s)' % len(devs))
        sock.sendall(struct.pack('>HHII', VERSION, OP_REP_DEVLIST, 0, len(devs)) +
                     b''.join(d.wire(True) for d in devs))
        return
    if code != OP_REQ_IMPORT:
        raise ConnectionError('unknown request %04x' % code)
    busid = recv_exact(sock, 32).split(b'\0')[0].decode()
    if paused():
        log('import of %s refused: a wheel test is using it' % busid)
        sock.sendall(struct.pack('>HHI', VERSION, OP_REP_IMPORT, 1))
        return
    dev = next((d for d in find_devices(specs) if d.busid == busid), None)
    if not dev:
        log('import of %s refused: not shared or not plugged in' % busid)
        sock.sendall(struct.pack('>HHI', VERSION, OP_REP_IMPORT, 1))
        return
    try:
        session = Session(sock, dev, ip)
    except OSError as e:
        log('could not open %s: %s' % (dev.node, e))
        sock.sendall(struct.pack('>HHI', VERSION, OP_REP_IMPORT, 1))
        return
    sock.sendall(struct.pack('>HHI', VERSION, OP_REP_IMPORT, 0) + dev.wire(False))
    log('attached %s (%04x:%04x)' % (busid, dev.vid, dev.pid))
    write_status(state='attached', client=ip, since=time.time(), traffic=None)
    try:
        session.run()
    finally:
        session.close()
        log('detached %s' % busid)
        write_status(state='waiting', client=None, since=time.time(), traffic=None)


def accept():
    """Accept a connection; None if it isn't from an allowed client. Dead peers are noticed in ~10 s."""
    sock, (ip, _p) = LISTEN.accept()
    if ip not in CONF['allow']:
        log('refused a connection from %s' % ip)
        sock.close()
        refused = [r for r in STATUS['refused'] if r['ip'] != ip]
        write_status(refused=([{'ip': ip, 'at': int(time.time())}] + refused)[:5])
        return None
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
    for opt, val in (('TCP_KEEPIDLE', 4), ('TCP_KEEPINTVL', 2), ('TCP_KEEPCNT', 3), ('TCP_USER_TIMEOUT', 8000)):
        if hasattr(socket, opt):
            sock.setsockopt(socket.IPPROTO_TCP, getattr(socket, opt), val)
    return sock, ip


def load_config(force=False):
    """Re-read --config when it changed. Returns True if it did."""
    global _conf_mtime
    if not CONFIG_PATH:
        return False
    try:
        m = os.stat(CONFIG_PATH).st_mtime
    except OSError:
        return False
    if m == _conf_mtime and not force:
        return False
    _conf_mtime = m
    try:
        with open(CONFIG_PATH) as f:
            c = json.load(f)
    except (OSError, ValueError) as e:
        log('config unreadable, keeping the old one: %s' % e)
        return False
    old_rt = CONF['realtime']
    for k in CONF:
        if k in c:
            CONF[k] = c[k]
    if CONF['realtime'] != old_rt:
        set_realtime(CONF['realtime'])
    return True


def set_realtime(prio):
    try:
        if prio:
            os.sched_setscheduler(0, os.SCHED_FIFO, os.sched_param(int(prio)))
            log('running at real-time priority %d' % prio)
        else:
            os.sched_setscheduler(0, os.SCHED_OTHER, os.sched_param(0))
    except OSError as e:
        log('could not set the priority: %s' % e)


def paused():
    try:
        return time.time() - os.stat(os.path.join(STATE_DIR, 'pause')).st_mtime < PAUSE_FRESH_S
    except OSError:
        return False


def session_must_end(ip):
    load_config()
    if not CONF['enabled']:
        return 'forwarding was turned off'
    if paused():
        return 'a wheel test is using the device'
    if ip and ip not in CONF['allow']:
        return '%s is no longer allowed' % ip
    return None


def write_status(**kv):
    STATUS.update(kv)
    devs = find_devices(CONF['devices'])
    STATUS['device'] = ({'busid': devs[0].busid, 'id': '%04x:%04x' % (devs[0].vid, devs[0].pid)}
                        if devs else None)
    STATUS['enabled'] = CONF['enabled']
    STATUS['updated'] = int(time.time())
    STATUS['pid'] = os.getpid()
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = os.path.join(STATE_DIR, 'status.json.tmp')
        with open(tmp, 'w') as f:
            json.dump(STATUS, f)
        os.replace(tmp, os.path.join(STATE_DIR, 'status.json'))
    except OSError:
        pass


def open_listener():
    global LISTEN
    LISTEN = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    LISTEN.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    LISTEN.bind(('0.0.0.0', int(CONF['port'])))
    LISTEN.listen(4)


def main():
    global VERBOSE, LISTEN, CONFIG_PATH
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--config', help='JSON settings file (enabled, allow, devices, realtime, port); '
                                     're-read whenever it changes, and overrides the options below')
    ap.add_argument('--device', action='append', default=[],
                    help="vid:pid (e.g. 046d:c26d) or bus id (e.g. 1-1); repeatable. A device that changes "
                         "its id (a wheel switching to PC mode) needs each id listed")
    ap.add_argument('--allow', action='append', default=[], help='client IP allowed to connect (repeatable)')
    ap.add_argument('--port', type=int, default=3240)
    ap.add_argument('--realtime', type=int, default=0, metavar='PRIO',
                    help='run at SCHED_FIFO priority PRIO (1-99), so a busy TV never makes it wait; '
                         "LG's audio and interrupt threads use 50, so stay below that")
    ap.add_argument('-v', '--verbose', action='store_true')
    a = ap.parse_args()
    VERBOSE = a.verbose
    CONF.update(allow=a.allow, devices=a.device, port=a.port, realtime=a.realtime)
    CONFIG_PATH = a.config
    if not load_config(force=True) and not CONFIG_PATH and not a.allow:
        sys.exit('give at least one --allow IP (or a --config): USB/IP has no authentication of its own')
    if not CONF['devices']:
        sys.exit('no --device to share')
    set_realtime(CONF['realtime'])
    log('sharing %s on port %d for %s' % (', '.join(CONF['devices']), CONF['port'], ', '.join(CONF['allow']) or 'nobody yet'))
    last_status = 0
    while True:
        load_config()
        if not CONF['enabled']:
            if LISTEN:
                LISTEN.close()
                LISTEN = None
                log('forwarding is off')
            write_status(state='off', client=None)
            time.sleep(1)
            continue
        if not LISTEN:
            try:
                open_listener()
                log('listening on port %d' % CONF['port'])
            except OSError as e:
                log('cannot listen on port %s: %s' % (CONF['port'], e))
                time.sleep(5)
                continue
        if time.time() - last_status > 1:
            write_status(state='paused' if paused() else 'waiting', client=None)
            last_status = time.time()
        if WAITING:
            sock, ip = WAITING.pop()
        else:
            if not select.select([LISTEN], [], [], 1.0)[0]:
                continue
            got = accept()
            if not got:
                continue
            sock, ip = got
        try:
            serve_client(sock, CONF['devices'], ip)
        except (ConnectionError, OSError) as e:
            log('connection ended: %s' % e)
        finally:
            sock.close()


if __name__ == '__main__':
    main()
