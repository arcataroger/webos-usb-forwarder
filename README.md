# Wheel Forwarder (webos-usb-forwarder)

Plug a racing wheel into your LG TV and play with it on your PC. Wheel Forwarder shares a USB
device plugged into a rooted LG webOS TV with a PC on the same network, over the standard
USB/IP protocol. The PC sees it as if it were plugged in directly, so its own drivers work:
G HUB, force feedback, pedals, everything.

**It's made for game streaming.** Stream games from the PC to the TV with
[Moonlight](https://moonlight-stream.org/) on the TV and [Sunshine](https://app.lizardbyte.dev/Sunshine/)
or [Apollo](https://github.com/ClassicOldSong/Apollo) on the PC, and plug the wheel into the TV:
its steering, pedals and buttons go to the PC, and the game's force feedback comes back to the
wheel. Moonlight alone can't do that: it only passes on standard gamepads, so a wheel loses its
proper axes, pedals and force feedback. Tested end to end with Forza Horizon 6 (with
[fh6-button-icons-fix](https://github.com/arcataroger/fh6-button-icons-fix) to show the wheel's
real button icons in the game). See [Related projects](#related-projects).

![The app's home screen](docs/images/home.jpg)

> **Tested with one wheel only:** a Logitech G923 for Xbox (in PC mode) on an LG OLED65G5
> (webOS 11.2), with a Windows 11 PC running usbip-win2, playing Forza Horizon 6 streamed to the
> TV. Forwarding should also work with other
> USB devices that use control, interrupt or bulk transfers (other wheels and pedals, gamepads,
> keyboards, most HID devices), but none has been tested. Isochronous devices (webcams, USB
> audio) are not supported. The app's wheel test and test race only know the G923 so far; see
> [Adding a wheel](#adding-a-wheel-for-agents).

> **Made with AI.** This project was written largely by an AI coding agent (Claude) and tested
> on the author's own TV and wheel. Review it before trusting it with yours.

## What it does

- **Forwarding:** a small USB/IP server on the TV (plain Python, no kernel modules), started at
  boot. The PC attaches the wheel with any USB/IP client.
- **Access by address:** USB/IP has no password, so only the PCs you allow can attach the wheel.
  Anyone else is refused and listed in the app with an **Allow** button.
- **The app** (remote or wheel: D-pad, A, B):
  - turn sharing on or off; real-time priority for steadier timing on a busy TV;
  - status, traffic and the server's log;
  - **Test the wheel:** live steering, pedals and buttons (with the wheel's own button icons),
    plus force-feedback nudges, rumble and a centering spring;
  - **Test race:** a small pseudo-3D driving game with live force feedback (centering, a pull
    through curves, rumble off the road, knocks) and a six-speed gearbox: automatic, or manual
    with the paddles, clutch and an H-shifter.
  - While the app is open it uses the wheel itself (unless the PC is using it); the PC gets it
    back when you leave the app.

| Test the wheel | Test race |
|---|---|
| ![Wheel test](docs/images/test.jpg) | ![Test race](docs/images/race.jpg) |

## Install

You need a **rooted** LG webOS TV with the [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel).

**From this project's own Homebrew repository** (recommended, so you get updates):

1. In the Homebrew Channel: **Settings → Repositories → Add repository**, and enter
   `https://arcataroger.github.io/webos-usb-forwarder/apps.json`
2. Find **Wheel Forwarder** in the app list and install it.
3. Open it once. It asks the Homebrew Channel for root access for its service, installs the
   server and its boot hook, and starts sharing.

**Or by hand:** download the `.ipk` from [Releases](https://github.com/arcataroger/webos-usb-forwarder/releases)
and install it with [webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop),
`ares-install`, or over SSH:

```sh
luna-send -n 1 luna://com.webos.appInstallService/dev/install \
  '{"id":"io.github.arcataroger.wheelforwarder","ipkUrl":"/tmp/<file>.ipk","subscribe":false}' </dev/null
```

Then open the app once, as above.

## Set up the PC (Windows)

1. In the app, **Add an address…** with your PC's IP address (or press **Allow** after its first
   attempt).
2. Install [usbip-win2](https://github.com/vadimgrn/usbip-win2) (attestation-signed drivers;
   make a restore point first, as its README suggests).
3. Attach the wheel (`<tv-ip>` is your TV's address):
   ```bat
   usbip list -r <tv-ip>
   usbip attach -r <tv-ip> -b 1-1 --receive-mode low-latency
   ```
   The client keeps retrying when the connection drops, so it follows the wheel through its
   reconnects (the G923 switches from Xbox to PC mode on the first attach).
4. To attach it at every Windows start, run once as admin while attached: `usbip port --stash`.

On Linux, the kernel's own `usbip attach -r <tv-ip> -b 1-1` works too.

## How it works

- `service/scripts/usbipd.py` is a user-space USB/IP server: the TV's kernel has no
  `usbip-host`, so it drives the device through usbfs (`/dev/bus/usb`) with asynchronous URBs.
  Settings in `/home/root/.config/usbforward/config.json`, re-read live; log in
  `/tmp/usbipd.log`.
- `service/scripts/wheeltest.py` reads the wheel and drives its force feedback for the test and
  the race, borrowing the wheel from the server while it runs.
- `service/service.js` (root, through the Homebrew Channel) installs and supervises them;
  `app/` is the TV app.
- The details, measurements and design decisions are in [docs/FINDINGS.md](docs/FINDINGS.md).

## Adding a wheel (for agents)

Forwarding works for any device; a profile only adds the in-app test and the race. An agent with
root SSH access to a TV that has the wheel plugged in can add one like this:

1. **Read [docs/FINDINGS.md](docs/FINDINGS.md) first**, especially "Adding another device" and
   the G923 findings (F2-F4), which show what to measure.
2. **Share it:** add its `vid:pid` to `devices` in `config.json` on the TV (and to `DEFAULTS` in
   `service/service.js`). If the PC driver switches it to another mode, list every id.
3. **Learn it on the TV** (with the PC detached): read its interfaces and endpoints from
   `/sys/bus/usb/devices/<busid>/`, fetch its HID report descriptor over usbfs (`GET_DESCRIPTOR`,
   type 0x22), and decode the input report: steering, pedals (and whether they rest at 0 or
   255), buttons, hat.
4. **Find its force-feedback protocol** from the Linux kernel driver for it (for example
   `hid-logitech-hidpp.c` for Logitech HID++ wheels, `hid-lg4ff.c` for older Logitech wheels,
   `hid-tmff2`/`hid-fanatecff` out of tree, or the generic HID PID protocol). Measure the
   sign: play a small constant force and watch which way the steering value moves.
5. **Write the profile** in `PROFILES` in `service/scripts/wheeltest.py`: ids, interface and
   endpoints, a `parse` function, the force-feedback driver, pedal names, button names, glyphs
   and roles. A new force-feedback protocol needs a driver class with the same methods as
   `HidppForceFeedback`. The app and the race take everything else from the profile.
6. **Button names and icons:** take them from the wheel's manual, or from an existing mapping
   (the G923's came from a Forza Horizon 6 icon project). Icons go in `app/glyphs/`.
7. **Test on the TV** with `./deploy.sh`, gently (the test caps force at 50%), record what you
   learned in `docs/FINDINGS.md`, and mark the wheel as tested in this README only after a person
   has confirmed it.

## Develop

- `./deploy.sh [ssh-host]` builds the IPK (`build.mjs`, no webOS SDK needed), installs it over
  SSH and elevates the service. `app/index.html` also opens in a desktop browser with canned data.
- Releases: push a tag `vX.Y.Z` matching `app/appinfo.json`'s version; the GitHub workflow builds
  the IPK, attaches it and its manifest to a release, and publishes the Homebrew repository to
  GitHub Pages.
- Testing from Linux/WSL: `tools/attach-linux.py` attaches through the kernel's vhci-hcd without
  the usbip tools; `tools/gip-probe.py` talks to an Xbox-mode device.

## Related projects

- [Moonlight](https://moonlight-stream.org/): the game-streaming client, with an
  [LG webOS version](https://github.com/mariotaku/moonlight-tv) that runs on the TV.
- [Sunshine](https://app.lizardbyte.dev/Sunshine/) or [Apollo](https://github.com/ClassicOldSong/Apollo)
  (a Sunshine fork): the streaming host on the PC.
- [usbip-win2](https://github.com/vadimgrn/usbip-win2): the Windows USB/IP client that attaches
  the forwarded wheel.
- [webOS Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel): installs and
  updates the app, and gives its service root.
- [fh6-button-icons-fix](https://github.com/marinsgabriel1997/fh6-button-icons-fix): shows a
  wheel's real button icons in Forza Horizon 6 instead of numbers; the G923 profile and icons
  used here were made for it ([G923 branch](https://github.com/arcataroger/fh6-button-icons-fix/tree/feat/steam-startup-fix-and-g923)).

- [Remote Remapper](https://github.com/arcataroger/webos-remote-remapper) and
  [Voice Search](https://github.com/arcataroger/webos-voice-search): the same author's other apps
  for rooted LG TVs (remap the Magic Remote's buttons; a push-to-talk voice assistant), installed
  the same way from their own Homebrew repositories.

## Credits and license

MIT (see [LICENSE](LICENSE)). The G923 button icons in `app/glyphs/` come from the G923 profile
made for [fh6-button-icons-fix](https://github.com/marinsgabriel1997/fh6-button-icons-fix) and are
drawn after the button art in Logitech's setup guide. Logitech, G923, G HUB, Xbox and LG are
trademarks of their owners; this project is not affiliated with them.
