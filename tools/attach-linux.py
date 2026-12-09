#!/usr/bin/env python3
"""Minimal USB/IP client for testing on Linux (e.g. WSL) without the usbip tools: list the server's
devices, import one, and hand the socket to the kernel's vhci-hcd. Run as root.

  attach-linux.py HOST            list
  attach-linux.py HOST BUSID      attach (the kernel keeps the connection; detach with --detach PORT)
  attach-linux.py --detach PORT
"""
import glob, socket, struct, subprocess, sys

VHCI = '/sys/devices/platform/vhci_hcd.0'


def recv_exact(s, n):
    b = b''
    while len(b) < n:
        d = s.recv(n - len(b))
        if not d:
            raise SystemExit('connection closed')
        b += d
    return b


def device(b):
    path, busid, busnum, devnum, speed, vid, pid, bcd, c, sc, p, cfg, ncfg, nif = \
        struct.unpack('>256s32sIIIHHHBBBBBB', b)
    return dict(busid=busid.split(b'\0')[0].decode(), busnum=busnum, devnum=devnum, speed=speed,
                vid=vid, pid=pid, cls=c, nif=nif)


def main():
    if sys.argv[1] == '--detach':
        open(VHCI + '/detach', 'w').write(sys.argv[2])
        return
    host = sys.argv[1]
    s = socket.create_connection((host, 3240), timeout=5)
    if len(sys.argv) == 2:
        s.sendall(struct.pack('>HHI', 0x0111, 0x8005, 0))
        _v, code, status, n = struct.unpack('>HHII', recv_exact(s, 12))
        print('devices: %d (status %d)' % (n, status))
        for _ in range(n):
            d = device(recv_exact(s, 312))
            ifs = [struct.unpack('>BBBx', recv_exact(s, 4)) for _ in range(d['nif'])]
            print(' %(busid)s %(vid)04x:%(pid)04x speed %(speed)d bus %(busnum)d dev %(devnum)d' % d, 'interfaces', ifs)
        return
    busid = sys.argv[2]
    s.sendall(struct.pack('>HHI', 0x0111, 0x8003, 0) + busid.encode().ljust(32, b'\0'))
    _v, code, status = struct.unpack('>HHI', recv_exact(s, 8))
    if status:
        raise SystemExit('import refused (status %d)' % status)
    d = device(recv_exact(s, 312))
    s.settimeout(None)
    subprocess.run(['modprobe', 'vhci-hcd'], check=False)
    # a free port of the right kind: full/low speed devices use the USB 2 ports
    status_lines = open(VHCI + '/status').read().split('\n')[1:]
    port = next(int(l.split()[1]) for l in status_lines
                if l.strip() and l.split()[0] == 'hs' and l.split()[2] == '004')
    devid = (d['busnum'] << 16) | d['devnum']
    open(VHCI + '/attach', 'w').write('%d %d %d %d' % (port, s.fileno(), devid, d['speed']))
    print('attached %s (%04x:%04x) on vhci port %d' % (busid, d['vid'], d['pid'], port))


if __name__ == '__main__':
    main()
