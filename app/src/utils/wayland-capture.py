#!/usr/bin/env python3
"""
Capture a screenshot on GNOME/KDE Wayland without a screen flash.

Strategy:
  1. Try org.gnome.Shell.Screenshot with flash=False — silent, GNOME only.
  2. Fall back to org.freedesktop.portal.Screenshot — works on KDE etc.
     (may cause a brief compositor flash on some setups)

Dependencies:
  python3-dbus, python3-gi  (pre-installed on Ubuntu + GNOME)

  GStreamer (required, install if missing):
    sudo apt install gstreamer1.0-tools gstreamer1.0-plugins-good  # Debian / Ubuntu
"""

import sys
import os
import base64
import tempfile
import subprocess
from urllib.parse import unquote
import random
import string

try:
    import dbus
    import dbus.mainloop.glib
    from gi.repository import GLib
except ImportError as exc:
    sys.stderr.write(
        f"Missing Python dependency: {exc}\n"
        "Install with: sudo apt install python3-dbus python3-gi gir1.2-glib-2.0\n"
    )
    sys.exit(2)

TIMEOUT_MS = 12_000  # 12 s — enough for the portal to respond

# Must be set before any SessionBus() calls
dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)


def _rand_token(n=10):
    return ''.join(random.choices(string.ascii_lowercase + string.digits, k=n))


def _png_to_jpeg_base64(png_path: str, quality: int = 85) -> str:
    """Convert a PNG file to a JPEG and return as base64."""
    with tempfile.NamedTemporaryFile(suffix='.jpg', delete=False) as tmp:
        jpg_path = tmp.name
    try:
        result = subprocess.run(
            [
                'gst-launch-1.0', '-q',
                'filesrc', f'location={png_path}',
                '!', 'pngdec',
                '!', 'videoconvert',
                '!', 'jpegenc', f'quality={quality}',
                '!', 'filesink', f'location={jpg_path}',
            ],
            capture_output=True,
            timeout=10,
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"GStreamer png→jpeg failed: {result.stderr.decode(errors='replace')}"
            )
        with open(jpg_path, 'rb') as f:
            return base64.b64encode(f.read()).decode()
    finally:
        if os.path.exists(jpg_path):
            os.unlink(jpg_path)


def capture_via_gnome_shell() -> str:
    """
    Use org.gnome.Shell.Screenshot with flash=False for a silent capture.
    GNOME-only. Raises dbus.exceptions.DBusException on non-GNOME compositors.
    Returns base64-encoded JPEG string.
    """
    bus = dbus.SessionBus()
    shell = bus.get_object('org.gnome.Shell', '/org/gnome/Shell/Screenshot')
    iface = dbus.Interface(shell, 'org.gnome.Shell.Screenshot')

    with tempfile.NamedTemporaryFile(suffix='.png', delete=False) as f:
        png_path = f.name

    try:
        # Screenshot(include_cursor, flash, filename)
        success, _ = iface.Screenshot(False, False, png_path)
        if not success:
            raise RuntimeError('org.gnome.Shell.Screenshot returned success=false')
        return _png_to_jpeg_base64(png_path)
    finally:
        try:
            os.unlink(png_path)
        except OSError:
            pass


def capture_via_screenshot_portal() -> str:
    """
    Call org.freedesktop.portal.Screenshot, wait for the Response signal,
    then convert the returned PNG to base64 JPEG.
    Returns base64-encoded JPEG string.
    """
    bus = dbus.SessionBus()

    portal_obj = bus.get_object(
        'org.freedesktop.portal.Desktop',
        '/org/freedesktop/portal/desktop',
    )
    screenshot_iface = dbus.Interface(
        portal_obj, 'org.freedesktop.portal.Screenshot'
    )

    # Build a unique request handle so we subscribe to the right Response signal
    sender = bus.get_unique_name().replace('.', '_').replace(':', '')
    req_token = f'cattr{_rand_token()}'
    req_path = (
        f'/org/freedesktop/portal/desktop/request/{sender}/{req_token}'
    )

    main_loop = GLib.MainLoop()
    state = {'uri': None, 'error': None}

    def _on_response(response, results):
        if response == 0:
            state['uri'] = str(results.get('uri', ''))
        else:
            state['error'] = (
                f'Screenshot portal denied (response code {response}). '
                'Make sure xdg-desktop-portal-gnome is running.'
            )
        main_loop.quit()

    bus.add_signal_receiver(
        _on_response,
        signal_name='Response',
        dbus_interface='org.freedesktop.portal.Request',
        path=req_path,
    )

    # Kick off the portal request (non-interactive = no dialog)
    screenshot_iface.Screenshot(
        '',  # parent window handle (empty → no parent)
        {
            'handle_token': dbus.String(req_token),
            'interactive': dbus.Boolean(False),
            'modal': dbus.Boolean(False),
        },
    )

    # Quit main loop automatically on timeout
    GLib.timeout_add(TIMEOUT_MS, main_loop.quit)
    main_loop.run()

    if state['error']:
        raise RuntimeError(state['error'])
    if not state['uri']:
        raise RuntimeError(
            'Screenshot portal timed out or returned no URI. '
            'Is xdg-desktop-portal-gnome running?'
        )

    uri = state['uri']
    png_path = unquote(uri[7:] if uri.startswith('file://') else uri)
    try:
        jpeg_b64 = _png_to_jpeg_base64(png_path)
    finally:
        # Clean up the temp PNG the portal wrote
        try:
            os.unlink(png_path)
        except OSError:
            pass

    return jpeg_b64


def main():
    try:
        # Prefer the GNOME Shell API (no flash); fall back to the XDG portal
        try:
            b64 = capture_via_gnome_shell()
        except Exception:
            b64 = capture_via_screenshot_portal()
        sys.stdout.write(b64)
        sys.stdout.flush()
        sys.exit(0)
    except Exception as exc:  # pylint: disable=broad-except
        sys.stderr.write(f'wayland-capture error: {exc}\n')
        sys.exit(1)


if __name__ == '__main__':
    main()
