# Findings and decisions

A running log of what we learned forwarding USB devices from a rooted LG webOS TV
(LG OLED65G5, webOS 11.2 / "webOS 25", Homebrew Channel) to a Windows PC, starting
with a Logitech G923 wheel. It records the non-obvious things, so the next person
(or agent) doesn't have to rediscover them. **Add to it** when you learn something
that cost real time, and give it a date.

Tested on an LG OLED65G5 (webOS 11.2) with a Logitech G923 for Xbox and a Windows 11 PC.

## Where things are

| What | Where |
|---|---|
| USB/IP server (generic, any device) | `service/scripts/usbipd.py` → TV `/home/root/.config/usbforward/usbipd.py` |
| Keeps the server running | `service/scripts/run.sh` (restarts it 5 s after any exit) |
| Settings | TV `/home/root/.config/usbforward/config.json`: `enabled`, `allow`, `devices`, `realtime`, `port` (defaults in `service/service.js`) |
| Status for the app | TV `/tmp/usbforward/status.json`; log `/tmp/usbipd.log` |
| Boot hook | TV `/var/lib/webosbrew/init.d/usbforward` (written by the service) |
| Wheel profiles (G923 only so far) | `PROFILES` in `service/scripts/wheeltest.py`: ids, endpoints, input parser, force-feedback driver, pedal and button names, glyphs, roles |
| Device-specific test | `service/scripts/wheeltest.py` (input, test effects, continuous game forces) |
| Test race | `app/game.js` (pseudo-3D canvas racer; forces through `wheeltest.py`'s `game` command) |
| App and root service | `app/`, `service/service.js` (`io.github.arcataroger.wheelforwarder`, `io.github.arcataroger.wheelforwarder.service`) |
| Build and install | `./deploy.sh` (uses `build.mjs`, no webOS SDK) |
| Release and Homebrew repository | `tools/release.mjs`, `.github/workflows/release.yml` (tag `vX.Y.Z`); repository at `https://arcataroger.github.io/webos-usb-forwarder/apps.json` |
| Windows client | usbip-win2 in `C:\Program Files\USBip\` (`usbip.exe`); persistent attach in its stash |
| Linux/WSL test tools | `tools/attach-linux.py`, `tools/gip-probe.py` |

## Adding another device

The server is generic: it forwards any device whose endpoints are control, interrupt
or bulk (game controllers, wheels, pedals, keyboards, most HID and serial gadgets).

1. **Look at it on the TV:** over SSH (root), read `/sys/bus/usb/devices/*/idVendor`,
   `idProduct`, `speed`, and each interface's `bInterfaceClass`, `driver` link and
   `ep_*/type` (see F2 for the G923's). Never share the TV's own built-in devices (the
   MediaTek Wi-Fi/Bluetooth module at `7-1`).
2. **Isochronous endpoints aren't supported** (webcams, USB audio, some capture cards):
   the server answers them with `-EINVAL`. Adding them means ISO packet descriptors in
   `Session.submit`/`reap` and usbfs ISO URBs.
3. **Add its id to `devices`** in `config.json` (and to `DEFAULTS` in `service.js` if it
   should be shared on a fresh install). If the PC's driver switches the device to another
   mode, it reconnects under a new product id: list every id (F3).
4. **One device at a time:** the server runs one session. A second shared device needs
   concurrent sessions (one `Session` per import, the poll loop per session or threads),
   and the "newest connection wins" rule (D5) then has to be per bus id.
5. **On the PC:** `usbip list -r <tv-ip>`, `usbip attach -r <tv-ip> -b <busid>
   --receive-mode low-latency`, then `usbip port --stash` as admin to attach it at boot.
6. **A test view is optional and device-specific:** write a helper like `wheeltest.py`
   (it borrows the device through the pause file, D6) and a view in `app/app.js`. Keep
   device knowledge out of `usbipd.py`.

## Decisions

| # | Date | Decision | Why |
|---|---|---|---|
| D1 | 2026-12-08 | Our own user-space USB/IP server over usbfs, speaking the standard protocol, with usbip-win2 as the Windows client. | The TV kernel has no `usbip-host` and no way to build modules for LG's kernel, but it has usbfs (F1). The standard protocol means an existing signed Windows driver, and the PC sees real USB: G HUB, force feedback and pedals work, unlike Moonlight/Sunshine, which only emulate an Xbox/PlayStation pad. VirtualHere was the closed-source alternative. |
| D2 | 2026-12-08 | Python, not Rust or C. | Measured 11–16 µs per message on the TV (F6), about 1% of one 1 ms USB poll. No cross-compiler needed, and it matches the other TV daemons. |
| D3 | 2026-12-08 | Keep TCP (USB/IP has no UDP mode). | Both ends disable Nagle (F6); on a wired LAN there's no loss for TCP to stall on. UDP would need a new protocol and Windows driver for no measurable gain. |
| D4 | 2026-12-08 | Access by IP allowlist, no password. Refused addresses are listed in the app with an Allow button. | USB/IP clients can't send credentials. The refused list stands in for pairing. |
| D5 | 2026-12-08 | The newest connection from an allowed client replaces the current session; TCP keepalive notices dead peers in ~10 s. | A PC that rebooted without closing its connection left the server holding a dead session, and the PC's reconnects queued behind it forever (F7). |
| D6 | 2026-12-08 | The wheel test borrows the device through `/tmp/usbforward/pause`, honoured only while touched within 6 s. | The server lets go within 0.5 s and refuses imports; a crashed test can't keep the wheel, and the PC reattaches by itself afterwards (usbip-win2 retries every 30 s). |
| D7 | 2026-12-08 | The server runs at SCHED_FIFO priority 10 (a setting in the app). | The TV has 2 CPUs online and a load average around 17; a normal-priority process waits its turn, which is the likeliest source of the slight, variable lag the user noticed. LG's audio and interrupt threads use 50, and the kernel's RT throttle (95%) still applies. |
| D8 | 2026-12-08 | A standalone app. No Voice Search integration, no Remote Remapper plugin. | The user's call: the wheel forwarder doesn't need voice control or a remote button. |
| D10 | 2026-12-08 | The test race is a pseudo-3D racer on a plain 2D canvas at 960×540, scaled up by CSS; its forces are three continuous effects (spring, constant, sine) kept in their slots and replaced in place, at most 25 times a second, zeroed if the game stops sending for 1 s. | Light enough for the TV (F9). Replacing effects in place, rather than RESET_ALL and a new effect per change, keeps forces continuous. The zero-on-silence rule means a frozen game can't leave the wheel pulling. |
| D11 | 2026-12-08 | While the app is open, one wheel session (wheeltest.py) serves navigation, the test and the race: the app takes the wheel by itself only when the PC isn't using it (else a "Use it here" row), and gives it back whenever it leaves the screen. D-pad = arrows, A = OK, B = Back. | The user wants the app navigable with the wheel, and the TV can only read the wheel while it holds it (the server and a test can't share interface 0). Never taking it from a PC mid-game without a press keeps forwarding the priority. |
| D12 | 2026-12-08 | The race's gearbox: automatic by default (remembered), manual with the paddles (right up, left down), the clutch disengages the drive (a clutchless shift gives a small kick), and a Driving Force Shifter (buttons 12-17) picks gears directly. View toggles the mode, Menu restarts, B leaves. | The user asked for clutch and paddles with an automatic mode; the kick and the shifter give more to test. |
| D13 | 2026-12-08 | Published through this project's own Homebrew Channel repository (GitHub Pages, `apps.json` in webosbrew's format), not webosbrew's central repository; the repo is public, MIT. | webosbrew's repository rejects apps made primarily by AI; the Homebrew Channel lets users add extra repository URLs. |
| D14 | 2026-12-08 | The app elevates its own service: when `status` says `root: false` it calls `luna://org.webosbrew.hbchannel.service/elevateService`, then the service's `quit`, and the next call starts it as root. | Any install method then works (Homebrew Channel, Dev Manager, `ares-install`, luna-send); `deploy.sh`'s manual elevation is only a shortcut. Tested on the TV from a fresh install. |
| D15 | 2026-12-08 | Wheel knowledge lives in `PROFILES` (wheeltest.py) and reaches the app in the `ready` event; pedals are reported 0 = released, 255 = pressed. | Adding a wheel is then a profile (plus a force-feedback driver if its protocol is new), not app changes. |
| D9 | 2026-12-08 | Test force feedback is capped at 50%, nudges last 0.3 s, and every effect replaces the last (RESET_ALL first). | A free wheel spins far on little force (F4); the test must stay safe and predictable. |

## Findings

### F1. The TV's USB stack (2026-12-08)
- Kernel 6.12 (aarch64, 32- and 64-bit loaders both present). No `usbip-host`/`vhci-hcd`
  modules; `/dev/bus/usb` (usbfs) is there and root can claim interfaces.
- HID drivers present: `hid-generic`, `logitech` (hid-lg), Sony, Nintendo and a few
  others. **No `hid-logitech-hidpp` and no hidraw**, so the TV itself can't drive the
  G923's force feedback; the test does it over usbfs (F4).
- usbfs keeps the URB's address, so `fcntl.ioctl` (which copies the argument) can't submit
  URBs: call libc's `ioctl` through ctypes with buffers that stay alive.
- `USBDEVFS_DISCONNECT_CLAIM` takes an interface from a kernel driver atomically;
  `USBDEVFS_IOCTL` + `USBDEVFS_CONNECT` gives it back.

### F2. The G923 for Xbox (2026-12-08)
- Plugged into the TV at bus id `1-1`, full speed.
- **Xbox mode, 046d:c26d** (how it powers up): one vendor interface (ff/47/d0), interrupt
  endpoints 0x01 out / 0x81 in, 64 bytes, 1 ms. Speaks Xbox GIP: after the GIP power-on
  (`05 20 00 01 00`) it sends announce (0x02, with its vid/pid), status (0x03) and input
  (0x20) messages. No TV driver binds it.
- **PC mode, 046d:c26e**: interface 0 is HID with input report 1 (11 bytes: hat 4 bits,
  23 buttons, 16-bit steering centred on 32768, three 8-bit pedals reading 255 when
  released, 3 vendor bits) plus HID++ reports 0x11/0x12, all on endpoints 0x01/0x81.
  Interface 1 is a vendor HID channel (report 1, 63 bytes; G HUB's). The TV's usbhid
  binds both.
- The wheel only sends input when something changes.
- **Button numbers** come from the G923 profile made for
  [fh6-button-icons-fix](https://github.com/arcataroger/fh6-button-icons-fix/tree/feat/steam-startup-fix-and-g923/profiles/logitech-g923-xbox)
  (a Forza Horizon 6 button-icon tool; checked in game
  for A, Y, both paddles, Menu, View and RSB): 1 A, 2 B, 3 X, 4 Y, 5 right paddle, 6 left
  paddle, 7 Menu, 8 View, 9 RSB, 10 LSB, 11 Xbox, 19 +, 20 −, 21/22 dial clockwise/back,
  23 dial press. Buttons 12-18 (Driving Force Shifter gears 1-6 and reverse) are the
  usual Logitech layout, untested. Linux can't name them: the HID descriptor only says
  Button 1-23, and hid-logitech-hidpp adds force feedback, not a button map.
- **Glyphs** in `app/glyphs/` are that profile's 16 icons, scaled to 96 px (drawn there from
  the vector art in Logitech's setup guide). `GLYPHS`/`BUTTON_NAMES`/`WB` in `app/app.js` and
  `BTN` in `app/game.js` hold the mapping.

### F3. Windows switches the wheel to PC mode, and it reconnects (2026-12-08)
- On the first attach, Logitech's Windows driver switched the wheel from c26d to c26e;
  it vanished and reappeared on the TV under the new id, with the TV's usbhid on it.
- So the server shares both ids and takes interfaces from local drivers while attached,
  and usbip-win2's automatic retry follows the wheel through the switch.
- The test sends `0f 00 01 01 42` on endpoint 0x01 to switch an Xbox-mode wheel itself
  (the G920's usb_modeswitch message). **Untested on the G923**: it was already in PC mode.

### F4. G923 force feedback is HID++ feature 0x8123 (2026-12-08)
- Same protocol as Linux's `hid-logitech-hidpp` G920/G923 support (which lists c26e):
  20-byte `11 ff <feature index> <function|swid> params…`, or 64-byte 0x12 reports for
  more than 16 params; replies come back on endpoint 0x81. Root `getFeature(0x8123)`
  gave index 11; 64 effect slots; 900° range.
- Effects used: constant (type 0), sine (1), spring (6), with the AUTOSTART bit (0x80)
  so a download plays at once; RESET_ALL (function 0x11) stops everything.
- **A positive constant force turns the wheel left** (steering value falls).
- 25% force for 0.6 s spun the free wheel about half a turn (to +32606 of ±32768).

### F5. Windows side: usbip-win2 (2026-12-08)
- v0.9.8.1, signed by the Open Source Codesigning Initiative (attestation-signed
  drivers): no test-signing mode needed. Made restore point 134 first. The installer
  asks for a reboot, but attaching worked before it.
- `usbip attach` keeps retrying every 30 s until `usbip attach --stop-all`.
- **Persistent attach:** `usbip port --stash` (as admin) saves the attached devices with
  their receive mode; the driver attaches them at every load.
- **Gotcha:** the installer adds a task that detaches everything at shutdown. A restart
  that was started and then cancelled had already detached the wheel, and the stash only
  reattaches at the next driver load. Fix by hand: `usbip attach --stashed`.
- Receive mode `low-latency` is set; the default is `zero-copy`.

### F6. Latency (2026-12-08)
- Round trip through the forwarder: 1.5–2 ms per read (measured from WSL).
- The TV is wired at 100 Mbps; pings under 1 ms with no loss.
- Server cost: 11–16 µs per message in Python (reap + pack + send), benchmarked on the TV.
- Nagle is off on both ends: the server sets `TCP_NODELAY`; usbip-win2 sends with
  `WSK_FLAG_NODELAY` (its own source).

### F7. Half-open connections after a PC restart (2026-12-08)
- The PC rebooted without closing its connection; the server's session never ended
  (default keepalive is 2 h), and with one session at a time the PC's reconnects waited
  in the listen queue. Fixed by D5.

### F8. Testing without the PC driver (2026-12-08)
- WSL2's kernel has `vhci-hcd` built in (`modprobe vhci-hcd`), so `tools/attach-linux.py`
  can do the USB/IP handshake and hand the socket to the kernel: the device enumerates in
  WSL. Run it as root (`wsl -u root`), and pass `/dev/...` paths with
  `MSYS_NO_PATHCONV=1` from Git Bash.
- From an ssh shell, give every `luna-send` `</dev/null`, or it can exit at once with no
  output and rc 0.

### F9. The test race on the TV (2026-12-08)
- Runs at a steady 60 fps in the app (WebAppMgr), with the CPU still about half idle.
- HID++ effects with length 0 play until replaced or reset (a 20% constant force held the
  wheel at full lock), and downloading to an existing slot replaces that effect at once.
- The input path to the game is wheel → `wheeltest.py` (60 events/s in the race) → service
  → luna subscription → app; forces go back through `testCommand` calls at ~25/s.
- Pedal order in report 1: accelerator, brake, clutch (as the G920; not yet confirmed by a
  press on this wheel).

### F10. Publishing through our own Homebrew repository (2026-12-08)
- The Homebrew Channel reads extra repositories from **Settings → Repositories → Add
  repository**; each is a URL serving `{"paging": {...}, "packages": [...]}` like
  `repo.webosbrew.org/api/apps.json`. A package carries `id`, `title`, `iconUri`,
  `manifestUrl`, the `manifest` itself, `pool`, `category`, `shortDescription` and
  `fullDescriptionUrl`. Ours points `manifestUrl` at `releases/latest/download/`, so a new
  release shows up without republishing the site.
- The channel's install (`luna://org.webosbrew.hbchannel.service/install` with `ipkUrl`,
  `ipkHash`, `id`) downloads, checks the SHA-256 and installs; tested with v0.5.0 from the
  published release.
- **Every install or update leaves the service without root** until the app is opened once
  (D14 re-elevates it). Forwarding doesn't stop meanwhile: the boot hook and `run.sh` run as
  root regardless, but new server code is only installed once the elevated service starts.
- The `github-pages` environment only allowed the default branch; a tag-triggered workflow
  needed a `v*` tag deployment policy.

### F11. End to end with game streaming (2026-12-08)
- The intended setup works: Forza Horizon 6 streamed from the PC to the TV (Moonlight on the
  TV, Sunshine/Apollo on the PC), the G923 plugged into the TV and forwarded to the PC, with
  steering, pedals and force feedback working in the game (the user's test).

