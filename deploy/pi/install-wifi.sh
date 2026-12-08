#!/bin/sh
# Installs the Dolly Pocket Wi-Fi helper. Run from the repo as root:
#   sudo sh deploy/pi/install-wifi.sh
# Safe to run again after updating the repo.
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this with sudo: sudo sh deploy/pi/install-wifi.sh" >&2
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"

if ! id dollypocket-wifi >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin dollypocket-wifi
fi

install -d -m 755 -o root -g root /usr/local/lib/dollypocket-wifi
install -m 644 -o root -g root "$REPO/server/wifi-server.mjs" /usr/local/lib/dollypocket-wifi/wifi-server.mjs
install -m 644 -o root -g root "$HERE/50-dollypocket-wifi.rules" /etc/polkit-1/rules.d/50-dollypocket-wifi.rules
install -m 644 -o root -g root "$HERE/dollypocket-wifi.service" /etc/systemd/system/dollypocket-wifi.service

systemctl daemon-reload
systemctl enable dollypocket-wifi
systemctl restart dollypocket-wifi
systemctl restart dollypocket-web
echo "Wi-Fi helper installed. Check it with: systemctl status dollypocket-wifi"
