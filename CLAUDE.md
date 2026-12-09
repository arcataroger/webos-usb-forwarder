# Notes for agents

- Read `docs/FINDINGS.md` first: where everything lives (TV and PC), the decisions behind
  the design, the G923's protocol details, and the steps for **adding another device**.
- When you learn something non-obvious that cost real time, add it to `docs/FINDINGS.md`
  with the date. Skip small details that are quick to rediscover.
- Keep `service/scripts/usbipd.py` generic; device-specific knowledge goes in a helper
  like `wheeltest.py` and the app.
- This app stands alone: no Voice Search integration and no Remote Remapper plugin (D8).
- The TV is reached with `ssh lgtv` (root). Give every `luna-send` `</dev/null`, and anchor
  `pkill -f` patterns (`^python3 /home/root/.config/usbforward/usbipd.py`).
- Releases: bump `app/appinfo.json`'s version, push a `vX.Y.Z` tag; the workflow builds the release and
  the Homebrew repository site. To add a wheel, follow the README's "Adding a wheel (for agents)".
- Install changes with `./deploy.sh`. Testing the wheel on the TV takes it from the PC;
  usbip-win2 reattaches it by itself within ~30 s.
