#!/usr/bin/env python3
"""Talk to an attached Xbox (GIP) device through usbfs, for testing the forwarder's data path:
send the GIP power-on command (interrupt OUT) and print what comes in (interrupt IN) for N seconds,
with the round-trip time of each read. Run as root: gip-probe.py /dev/bus/usb/BBB/DDD [seconds]"""
import ctypes, fcntl, os, struct, sys, time

BULK = 0xC0185502            # _IOWR('U', 2, struct usbdevfs_bulktransfer), 64-bit
CLAIM = 0x8004550F
libc = ctypes.CDLL(None, use_errno=True)


def xfer(fd, ep, data_or_len, timeout_ms):
    if isinstance(data_or_len, int):
        buf = ctypes.create_string_buffer(data_or_len)
        n = data_or_len
    else:
        buf = ctypes.create_string_buffer(data_or_len, len(data_or_len))
        n = len(data_or_len)
    req = struct.pack('IIIxxxxQ', ep, n, timeout_ms, ctypes.addressof(buf))
    rb = ctypes.create_string_buffer(req, len(req))
    r = libc.ioctl(fd, BULK, rb)
    if r < 0:
        return -ctypes.get_errno(), b''
    return r, buf.raw[:r]


fd = os.open(sys.argv[1], os.O_RDWR)
secs = float(sys.argv[2]) if len(sys.argv) > 2 else 5
fcntl.ioctl(fd, CLAIM, struct.pack('I', 0))
t0 = time.time()
r, _ = xfer(fd, 0x01, bytes([0x05, 0x20, 0x00, 0x01, 0x00]), 1000)   # GIP power on
print('power-on sent: %s (%.1f ms)' % (r, (time.time() - t0) * 1000))
end, n, kinds = time.time() + secs, 0, {}
while time.time() < end:
    t = time.time()
    r, d = xfer(fd, 0x81, 64, 500)
    if r == -110:                            # ETIMEDOUT: nothing to read
        continue
    if r < 0:
        print('read error', os.strerror(-r))
        break
    n += 1
    kinds[d[0]] = kinds.get(d[0], 0) + 1
    if n <= 8 or d[0] != 0x20:
        print('%6.1f ms  %s' % ((time.time() - t) * 1000, d.hex(' ')))
print('%d messages in %.0f s; by type: %s' % (n, secs, {('%02x' % k): v for k, v in kinds.items()}))
