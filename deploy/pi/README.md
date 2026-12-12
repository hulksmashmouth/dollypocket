# Running Dolly Pocket standalone on a Raspberry Pi 5

Everything — Ollama and the chat UI itself — running on one Pi, booting
straight into a fullscreen kiosk. No phone, no Mac required.

Assumes: Pi 5 8GB, NVMe SSD via a bottom-mount HAT (e.g. Pimoroni NVMe Base),
Raspberry Pi OS Lite 64-bit, default `pi` user, repo cloned to
`/home/pi/dollypocket`. Adjust paths/usernames in the `.service` files if yours
differ.

## 1. Flash & boot

1. Flash Raspberry Pi OS **Lite** (64-bit) to a microSD card with Raspberry Pi
   Imager — you need this once to set the boot order to PCIe/NVMe, even if
   you never boot from the card again.
2. Boot once from the microSD, then:
   ```sh
   sudo raspi-config
   # Advanced Options → PCIe Speed → enable Gen 3
   # Advanced Options → Boot Order → NVMe/USB Boot
   sudo reboot
   ```
3. Flash the same OS image onto the NVMe drive (via `rpi-imager` targeting
   the NVMe device, or `rpi-clone` from the running SD card), then power off,
   remove the SD card, and boot from NVMe going forward.

## 2. Base packages

```sh
sudo apt update && sudo apt install -y nodejs npm cage seatd chromium git python3-venv wlr-randr
# Debian's seatd has no "seat" group (unlike Arch) — its seatd.service runs as
# `seatd -g video`, so `video` is what grants seat access here. See Troubleshooting.
sudo usermod -aG video,input,render pi
curl -fsSL https://ollama.com/install.sh | sh
```

## 3. Pull a model sized for your RAM

```sh
# 8GB Pi — comfortable:
ollama pull llama3.2:3b
# fallback if you're still on 2GB:
ollama pull qwen2.5:0.5b
```

Update `DEFAULT_MODEL` in [`src/settings.ts`](../../src/settings.ts) to match
whichever you pulled, or just set it once from the app's Settings sheet after
first boot.

## 4. Get the app onto the Pi

```sh
cd /home/pi
git clone <your-repo-url> dollypocket
cd dollypocket
npm install
npx expo export --platform web
```

This produces `dist/`, a static build the Pi serves to itself — no Metro dev
server involved. Re-run the export any time you change the app and want to
update the kiosk.

## 5. Optional: knowledge base (Wikipedia retrieval)

Lets the app retrieve real background on a topic (e.g. Dolly Parton's actual
history) as context before answering, instead of relying on whatever a small
local model happens to remember from pretraining. Skip this section (and
`dollypocket-knowledge` below) if you don't want it — it's on by default in
Settings but fails silently with no server running.

```sh
ollama pull nomic-embed-text
cd /home/pi/dollypocket
# pulls in ~265 pages — every song, album, award, filmography entry, and
# Dollywood page Wikipedia has on her (recurses one level into subcategories)
node scripts/import-knowledge.mjs "Dolly Parton" --category "Dolly Parton"
```

This fetches each Wikipedia article's plain-text extract, chunks it, embeds
every chunk via Ollama, and writes `server/data/knowledge.json`. Re-run any
time to add more topics (existing chunks for a topic are replaced, others
left alone) — see the script's header comment for the exact usage, including
explicit-title and local-file (`--file`) import modes.

Expect this to take a while — hundreds of Wikipedia + Ollama-embed calls —
and note it deliberately can't pull song lyrics (copyrighted; Wikipedia
excludes them too). It backs off automatically if Wikipedia rate-limits it
rather than failing outright.

## 6. Optional: Dolly's voice (Piper text-to-speech)

Lets the app read replies aloud, fully offline — no cloud TTS. Skip this
section (and `dollypocket-tts` in the next step) if you don't want the
feature; Dolly's Voice is on by default in Settings, so turn it off there if you skip this.

```sh
cd /home/pi/dollypocket/server
python3 -m venv piper-venv
piper-venv/bin/pip install piper-tts
piper-venv/bin/python3 -m piper.download_voices en_US-amy-medium --data-dir voices
```

`en_US-amy-medium` is the warmest-sounding voice in Piper's stock catalog.
None of Piper's voices are Southern, so `server/piper-tts-server.py` adds the
accent itself (`server/drawl.py`): it rewrites the pronunciation before
synthesis ("I" → "Ah", "-ing" → "-in'", drawled vowels) and slows her down a
touch. It keeps the voice loaded between requests, so each sentence is ready
in a fraction of a second and she can talk while the reply is still being
written. Dolly's Voice is on by default once `dollypocket-tts` (below) is
running.

## 7. Optional: Spotify (play Dolly's music in the kiosk browser)

Lets you type `play Jolene` (or `play some Dolly`) in the chat and hear it
through the kiosk, using Spotify's Web Playback SDK — the page itself becomes
a Spotify device. Needs **Spotify Premium**. Skip this section if you don't
want it; the Spotify section in Settings just explains what's missing.

1. In the [Spotify developer dashboard](https://developer.spotify.com/dashboard)
   create an app and register the redirect URI **`http://127.0.0.1:8080/`**
   exactly. Spotify rejects `localhost` — which is why
   `dollypocket-kiosk.service` loads `http://127.0.0.1:8080` rather than
   `localhost`. (Since Feb 2026, new dev-mode apps need the owner to have
   Premium and are capped at 5 users — plenty for personal use.)
2. Give the build your client ID (it's a public value, not a secret) and
   rebuild — Expo inlines it at bundle time:
   ```sh
   cd /home/pi/dollypocket
   echo 'EXPO_PUBLIC_SPOTIFY_CLIENT_ID=paste_your_client_id_here' > .env.local
   npx expo export --platform web
   ```
3. Spotify's player needs Widevine DRM in Chromium. Raspberry Pi's own
   Chromium can use the `libwidevinecdm0` package; check it exists for your
   architecture before installing:
   ```sh
   apt-cache policy libwidevinecdm0
   sudo apt install -y libwidevinecdm0
   sudo systemctl restart dollypocket-kiosk
   ```
   If apt reports no candidate, Chromium here can't decode Spotify and the
   app will show "This browser can't play Spotify" — see Troubleshooting.
4. Open Settings → Spotify → **Connect Spotify**. The first login happens in
   the kiosk's own browser, so you'll need a keyboard (USB or the Bluetooth
   one); after that the refresh token keeps you signed in.
5. Audio has to leave the Pi somehow: the Pi 5 has no 3.5mm jack, so use
   HDMI audio, USB, or Bluetooth.

## 8. Install the services

```sh
sudo cp deploy/pi/*.service /etc/systemd/system/
sudo install -m 755 deploy/pi/vt-hotkeys.py /usr/local/bin/dollypocket-vt-hotkeys
sudo systemctl daemon-reload
sudo systemctl enable --now seatd dollypocket-web dollypocket-knowledge dollypocket-tts dollypocket-kiosk dollypocket-vt-hotkeys
```

- **dollypocket-web** — serves `dist/` on `:8080` (see
  [`server/static-server.mjs`](../../server/static-server.mjs))
- **dollypocket-knowledge** — Wikipedia-backed retrieval on `:11435` (see step
  5 above); safe to `systemctl disable dollypocket-knowledge` if you skipped
  that step
- **dollypocket-tts** — Piper text-to-speech on `:11436` (see step 6 above);
  safe to `systemctl disable dollypocket-tts` if you skipped that step
- **dollypocket-wifi** — Wi-Fi helper on `:11437` (see step 11 below); it is
  installed by its own script, not by the `cp` above, because it needs a
  dedicated user and a polkit rule. The `cp` above does copy its `.service`
  file, which is harmless
- **dollypocket-kiosk** — `cage` (minimal Wayland kiosk compositor) running
  Chromium fullscreen against `127.0.0.1:8080`
- **dollypocket-vt-hotkeys** — **F2** switches from the kiosk to a text
  console (tty2) and **F1** switches back (see
  [`vt-hotkeys.py`](vt-hotkeys.py)). Ctrl+Alt+F2 / Ctrl+Alt+F1 work too,
  since the kiosk runs `cage -s`.

The production build reaches Ollama, the knowledge server, Piper and the Wi-Fi
helper through `dollypocket-web` itself, which forwards `/ollama`,
`/knowledge`, `/tts` and `/wifi` to ports 11434–11437 on the Pi (see `guessDefaultBaseUrl()` and friends in
`src/settings.ts`). No Settings changes are needed on first boot, and nothing
but port 8080 has to be reachable from other devices.

## 9. Sanity checks

```sh
systemctl status dollypocket-web dollypocket-knowledge dollypocket-tts dollypocket-kiosk ollama
journalctl -u dollypocket-kiosk -f   # if the screen stays black
curl localhost:8080              # should return the app's index.html
curl localhost:8080/ollama/api/tags   # same list, through the web server's forwarding
curl localhost:11434/api/tags    # should list your pulled model(s)
curl localhost:11435/health      # should report imported chunk count/topics
curl localhost:11436/health      # should report the configured Piper voice
```

## 10. Optional: use it from your phone, anywhere

The Pi does all the work, so a phone only needs a way to reach it.
[Tailscale](https://tailscale.com) (free for personal use) puts the Pi and
your phone on a private network that works from anywhere, with nothing opened
to the public internet, and gives the Pi an HTTPS address. Added to the home
screen, that address opens Dolly Pocket fullscreen like an app. No App Store
or Apple developer account is involved.

1. Install Tailscale on the Pi and log in (it prints a link to open):
   ```sh
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   ```
2. In the [Tailscale admin console](https://login.tailscale.com/admin/dns),
   under DNS, make sure **MagicDNS** is on and turn on **HTTPS Certificates**.
3. Serve the app over HTTPS (`--bg` keeps it running across reboots):
   ```sh
   sudo tailscale serve --bg 8080
   tailscale serve status
   ```
   The status shows the address, like `https://dollypocket.<tailnet>.ts.net`.
4. Install the Tailscale app on your iPhone and log in with the same account.
5. Open that address in Safari, then Share → **Add to Home Screen**.

The Pi has to be on and online at home for this to work. Spotify won't play
on the phone: its Web Playback SDK doesn't support mobile browsers. (It does
work from a laptop browser at this address if you register
`https://dollypocket.<tailnet>.ts.net/` as another redirect URI in the Spotify
dashboard.)

## 11. Optional: pick Wi-Fi from the touchscreen

Settings → **Wi-Fi networks…** lists nearby networks, shows which one the Pi is
on, and joins another (asking for the password when it needs one). Without this
step the button just says the Wi-Fi helper isn't running. It needs
NetworkManager (the default on Raspberry Pi OS Trixie) managing `wlan0`.

```sh
cd /home/pi/dollypocket
npx expo export --platform web
sudo sh deploy/pi/install-wifi.sh
```

(Use your own repo path and user, as in the other steps.) The script is safe to
re-run after pulling updates. It restarts `dollypocket-web`, so the kiosk
reloads once. It:

- creates a login-less system user `dollypocket-wifi`;
- copies `server/wifi-server.mjs` to `/usr/local/lib/dollypocket-wifi/`
  (root-owned, so nothing the app user can edit ever runs with Wi-Fi powers);
- installs `deploy/pi/50-dollypocket-wifi.rules` into
  `/etc/polkit-1/rules.d/`;
- installs and starts `dollypocket-wifi.service`.

Check it:

```sh
systemctl status dollypocket-wifi
curl localhost:8080/wifi/status
curl localhost:8080/wifi/networks
```

**Why a polkit rule?** NetworkManager only lets someone change connections if
they're sitting at a local login session (or are root). The app's services are
system services, so by default `nmcli` from them says "Not authorized". The
rule grants exactly four NetworkManager actions (`wifi.scan`, `network-control`,
`settings.modify.system`, `settings.modify.own`) to the one `dollypocket-wifi`
user. It does not give Wi-Fi powers to your normal user or to the rest of the
app, and does not allow turning the Wi-Fi radio on/off.

**Who can change the Wi-Fi?** Changing the Pi's network from a web page is a
real risk, and the Pi is reachable over the LAN and your tailnet, so:

- Only requests from the kiosk's own browser (loaded from `127.0.0.1` or
  `localhost`, connecting from the Pi itself) can join or forget a network. The
  web server checks this and rejects requests that carry Tailscale/proxy
  forwarding headers, that name any other Host, that don't come from the app's
  own page (Origin check), or that aren't JSON.
- Everyone else (phone over Tailscale, laptop on the LAN) can only *look*: the
  Wi-Fi screen shows the networks and says to use the Pi's screen to change
  them. Switching Wi-Fi from a remote device would cut off that very device
  anyway.
- The helper listens on `127.0.0.1` only and trusts the web server's verdict,
  so don't expose port 11437 (or put another proxy in front of
  `localhost:8080` that rewrites Host to a loopback name).
- Passwords are validated (8-63 characters, or a 64-digit hex key) and never
  logged. They're passed to `nmcli` as an argument, so for the few seconds a
  join takes, anyone logged into the Pi could see it with `ps`. They are
  stored by NetworkManager in `/etc/NetworkManager/system-connections/`
  (root-only), as with any other Wi-Fi join.
- If a join fails, the half-created saved network is deleted and the Pi goes
  back to the network it was on.

Work or school networks that need a username (WPA-Enterprise) aren't supported
from the touchscreen; neither is turning the Wi-Fi radio on (the app tells you
if it's off). Fall back to `sudo nmtui` over SSH for those.

To test the helper without a Pi: `npm run test:wifi` (runs it against a fake
`nmcli`).

## Known rough edges

- **Thermal**: sealed cases with no vents will throttle under sustained
  inference load. Watch `vcgencmd measure_temp` under a chat session before
  you seal anything permanently.
- **cage/chromium black screen**: almost always `seatd` not running, or `pi`
  missing from the `video`/`input`/`render` groups (see Troubleshooting) —
  check `journalctl -u dollypocket-kiosk` first.

- **Boots to the text console (often with an auto-login) though
  `dollypocket-kiosk` is running**: a console login landed on tty1 after cage
  took it and switched it back to text mode — the log shows `drmModePageFlip
  failed: Invalid argument`, and restarting the kiosk "fixes" it until the
  next boot. The unit's `Conflicts=getty@tty1.service` prevents this; make
  sure your installed copy has that line (console auto-login set up via
  `raspi-config` is what usually puts a login on tty1).
- **DSI displays**: if you end up on a DSI panel instead of HDMI, you'll need
  the matching `dtoverlay` in `/boot/firmware/config.txt` — not covered here
  since the panel isn't picked yet.

## Troubleshooting

- **Wi-Fi screen says "isn't set up to change Wi-Fi yet" (Not authorized)**:
  the polkit rule is missing or the helper isn't running as
  `dollypocket-wifi`. Re-run step 11, then `journalctl -u dollypocket-wifi` and
  `sudo -u dollypocket-wifi nmcli general permissions` (the `network-control`
  and `settings.modify.system` lines should say `yes`).
- **Wi-Fi screen says the helper isn't running**: `systemctl status
  dollypocket-wifi`; and make sure `dollypocket-web` was restarted after
  updating (it does the `/wifi` forwarding and the who-is-asking check).
- **Wi-Fi screen shows "use the Pi's own screen" on the kiosk itself**: the
  kiosk must load `http://127.0.0.1:8080` (see the Spotify entry below), not a
  LAN or Tailscale address.

- **Spotify says "INVALID_CLIENT: Invalid redirect URI" (or Settings tells you
  to open the page at 127.0.0.1)**: Spotify only accepts `http` redirects to
  the loopback IP literal `127.0.0.1`, never the `localhost` hostname, and the
  URI must be registered in the dashboard exactly (`http://127.0.0.1:8080/`,
  trailing slash included). The kiosk must therefore load
  `http://127.0.0.1:8080` — if your installed copy of
  `/etc/systemd/system/dollypocket-kiosk.service` still says `localhost`,
  change it and `sudo systemctl daemon-reload && sudo systemctl restart
  dollypocket-kiosk`.

- **Spotify shows "This browser can't play Spotify"**: Chromium has no
  Widevine DRM module, which the Web Playback SDK needs. Run
  `apt-cache policy libwidevinecdm0` — if it lists a candidate, install it
  (step 7) and restart the kiosk. If there's no candidate for your
  architecture, in-browser playback isn't possible on this Chromium; the
  fallback is [Raspotify](https://dtcooper.github.io/raspotify/), which makes
  the Pi itself a Spotify Connect speaker (Premium, personal use only; it's
  built on the unofficial librespot library) — the app would then need to
  target that device instead of an in-page player.

- **Need to rotate the display (e.g. a portrait panel mounted landscape)**:
  the kernel's `video=...,rotate=` cmdline parameter only rotates the text
  console (fbcon). It turns the opposite way to `wlr-randr`'s transform: on
  the Waveshare panel the kiosk's `--transform 90` pairs with `rotate=90`
  for an upright console (`rotate=270` leaves it upside down) — `cage`, a Wayland compositor, doesn't read it at all, so
  it has no effect on the kiosk itself. Rotate at the compositor level
  instead with `wlr-randr` (already in step 2's package list):
  ```sh
  XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-0 wlr-randr
  ```
  lists your actual output name and current transform — confirm it matches
  before changing anything. `dollypocket-kiosk.service` already applies
  `--transform 90` to `HDMI-A-2` as the first command inside cage's session,
  before Chromium launches, so the app never appears unrotated; adjust the
  output name/transform value (`90`/`180`/`270`/`flipped`/etc.) in its
  `ExecStart` to match your panel and mounting.

- **Boots to a full desktop instead of the kiosk, or `dollypocket-kiosk`
  intermittently fails with DRM errors** (e.g. `Failed to set DPMS property:
  Permission denied`): you likely flashed Raspberry Pi OS **Desktop** instead
  of **Lite** in Raspberry Pi Imager — an easy toggle to miss. `lightdm`
  auto-launches a desktop compositor (`labwc`) on boot, which grabs DRM
  master for the display; `cage` (via `dollypocket-kiosk`) then intermittently
  fights it for control, winning or losing depending on timing. Everything
  in this doc assumes `cage` is the *only* thing touching the display, so
  disable the desktop rather than trying to make them coexist:
  ```sh
  sudo systemctl disable --now lightdm
  sudo systemctl set-default multi-user.target
  sudo reboot
  ```

- **`dollypocket-kiosk` fails with "Failed to spawn client: No such file or
  directory"**: on Trixie-based Raspberry Pi OS, `chromium-browser` is a
  transitional dummy package with no actual binary — the real one installs
  as plain `chromium` at `/usr/bin/chromium`. Step 2 above and
  `dollypocket-kiosk.service` already use `chromium`; if you're seeing this,
  check `which chromium` and update `ExecStart` in the service file to match
  wherever it actually landed.

- **`dollypocket-kiosk` doesn't come back after a reboot** even though
  `systemctl enable --now` worked in the current session: its `[Install]`
  section needs `WantedBy=multi-user.target`, not `graphical.target` —
  Raspberry Pi OS **Lite** boots to `multi-user.target` and never reaches
  `graphical.target`, so a unit only wanted by the latter never auto-starts.
  `--now` masks this the first time by starting it immediately regardless of
  target; the gap only shows up on the next real reboot.

- **No `seat` group on Debian**: Arch-based seatd setups add the user to a
  `seat` group, but Raspberry Pi OS's `seatd` package doesn't create one —
  its `seatd.service` runs as `seatd -g video`, so group membership is
  granted through `video` instead. Add `pi` to `video`, `input`, and
  `render` (step 2 above already does this); adding a nonexistent `seat`
  group will just fail/no-op rather than granting anything.

- **Testing from another device before a display arrives**: open
  `http://<pi-ip>:8080` in a browser on your phone or laptop. The app talks
  to Ollama, the knowledge server and Piper through that same port, so
  Ollama needs no `OLLAMA_HOST`/`OLLAMA_ORIGINS` changes. If the page loads
  but chat fails, check `curl http://<pi-ip>:8080/ollama/api/tags` from the
  other device.

- **Waveshare 3.2" HDMI LCD (H) (480x800)**: this panel needs a custom mode
  in `/boot/firmware/config.txt` (append after the `[all]` section):
  ```
  hdmi_force_hotplug=1
  hdmi_group=2
  hdmi_mode=87
  hdmi_timings=480 0 50 20 50 800 0 19 20 20 0 0 0 60 0 38000000 6
  ```
  Also note the Pi 5 has no full-size HDMI port — you'll need a
  micro-HDMI-to-HDMI adapter to connect this panel.

  **This custom mode plus `vc4-kms-v3d` (the only display driver Pi 5
  supports) hits a real driver bug**: cage/Chromium start fine, but nothing
  renders — `journalctl -u dollypocket-kiosk` fills with `Swapchain for
  output 'HDMI-A-2' failed test`. This is
  [raspberrypi/linux#4516](https://github.com/raspberrypi/linux/issues/4516);
  their fix (switch to the legacy `vc4-fkms-v3d` driver) isn't an option on
  Pi 5, which has no fkms fallback. Instead, work around it at the
  compositor level by dropping wlroots to non-atomic KMS —
  `dollypocket-kiosk.service` already sets:
  ```ini
  Environment=WLR_DRM_NO_ATOMIC=1
  Environment=WLR_NO_HARDWARE_CURSORS=1
  ```
