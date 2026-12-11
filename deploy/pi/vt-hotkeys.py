#!/usr/bin/env python3
"""Single-key console switching for the kiosk.

F2 (Fn+F2 on keyboards whose F-row defaults to media keys) switches from the
kiosk on tty1 to a text console on tty2; F1 switches back. Without this it's
Ctrl+Alt+F2 / Alt+F1, an awkward chord on a small keyboard.

Some keyboards send a media key from the F1 key instead of F1 (the kiosk's
USB one sends Home/Back), so those count as F1 too. They only act while the
console is showing, so in the kiosk they behave as before.

cage only sees keys while the kiosk is on screen, and the text console only
while it is, so this reads the keyboards directly (evdev) instead and asks the
kernel to change VT. seatd hands the display over just as it does for
Ctrl+Alt+F2. Only the keys below are acted on; nothing is recorded.

Runs as root (VT switching needs it) from dollypocket-vt-hotkeys.service.
Standard library only, so it needs nothing installed.
"""

import fcntl
import glob
import os
import select
import struct
import time

KIOSK_VT = 1
CONSOLE_VT = 2

EV_KEY = 0x01
KEY_F1 = 59
KEY_F2 = 60
KEY_BACK = 158
KEY_HOMEPAGE = 172
PRESS = 1

TO_CONSOLE = {KEY_F2}
TO_KIOSK = {KEY_F1, KEY_HOMEPAGE, KEY_BACK}

# struct input_event on 64-bit Linux: struct timeval, __u16 type, __u16 code, __s32 value.
EVENT = struct.Struct("llHHi")

VT_ACTIVATE = 0x5606
VT_WAITACTIVE = 0x5607

RESCAN_SECONDS = 5  # picks up keyboards plugged in or paired after boot


def active_vt() -> int:
    with open("/sys/class/tty/tty0/active") as f:
        return int(f.read().strip().removeprefix("tty"))


def switch_to(vt: int) -> None:
    fd = os.open("/dev/tty0", os.O_RDWR | os.O_NOCTTY)
    try:
        fcntl.ioctl(fd, VT_ACTIVATE, vt)
        fcntl.ioctl(fd, VT_WAITACTIVE, vt)
    finally:
        os.close(fd)


def handle(code: int) -> None:
    current = active_vt()
    if code in TO_CONSOLE and current == KIOSK_VT:
        switch_to(CONSOLE_VT)
    elif code in TO_KIOSK and current != KIOSK_VT:
        switch_to(KIOSK_VT)


def main() -> None:
    devices: dict[str, int] = {}  # path -> fd
    next_scan = 0.0

    while True:
        now = time.monotonic()
        if now >= next_scan:
            for path in glob.glob("/dev/input/event*"):
                if path not in devices:
                    try:
                        devices[path] = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
                    except OSError:
                        pass
            next_scan = now + RESCAN_SECONDS

        by_fd = {fd: path for path, fd in devices.items()}
        ready, _, _ = select.select(list(by_fd), [], [], RESCAN_SECONDS)
        for fd in ready:
            try:
                data = os.read(fd, EVENT.size * 64)
            except BlockingIOError:
                continue
            except OSError:  # unplugged
                os.close(fd)
                del devices[by_fd[fd]]
                continue
            for offset in range(0, len(data) - EVENT.size + 1, EVENT.size):
                _, _, etype, code, value = EVENT.unpack_from(data, offset)
                if etype == EV_KEY and value == PRESS and code in TO_CONSOLE | TO_KIOSK:
                    try:
                        handle(code)
                    except OSError as e:
                        print(f"VT switch failed: {e}", flush=True)


if __name__ == "__main__":
    main()
