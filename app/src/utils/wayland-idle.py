#!/usr/bin/env python3
"""
Return current system idle time in seconds on GNOME Wayland via Mutter's
org.gnome.Mutter.IdleMonitor DBus API.

Outputs a single integer (seconds) to stdout.
Exits 0 on success, 1 on error.

Unlike using gdbus directly from an Electron child process, this script
is intentionally run WITHOUT DISPLAY set so it doesn't open an X11
connection. An X11 connection opened by a child process can reset Mutter's
idle timer, causing it to always read 0.
"""

import sys
import os

try:
    import dbus
    import dbus.mainloop.glib
except ImportError as exc:
    sys.stderr.write(f'Missing Python dependency: {exc}\n')
    sys.exit(1)

def main():
    try:
        dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
        bus = dbus.SessionBus()

        idle_obj = bus.get_object(
            'org.gnome.Mutter.IdleMonitor',
            '/org/gnome/Mutter/IdleMonitor/Core',
        )
        idle_iface = dbus.Interface(idle_obj, 'org.gnome.Mutter.IdleMonitor')

        # Returns idle time in milliseconds
        idle_ms = idle_iface.GetIdletime()
        idle_secs = int(idle_ms) // 1000

        sys.stdout.write(str(idle_secs))
        sys.stdout.flush()
        sys.exit(0)

    except Exception as exc:
        sys.stderr.write(f'wayland-idle error: {exc}\n')
        sys.exit(1)

if __name__ == '__main__':
    main()
