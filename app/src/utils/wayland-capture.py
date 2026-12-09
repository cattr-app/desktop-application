#!/usr/bin/env python3
"""
Capture a screenshot on GNOME/KDE Wayland without a screen flash.

Strategy (tried in order):
  1. org.gnome.Shell.Screenshot with flash=False — silent, GNOME < 42 only.
  2. org.freedesktop.portal.ScreenCast + PipeWire — silent, GNOME 42+, KDE 5.27+.
     First run shows a one-time source-picker dialog; subsequent runs are silent
     because the restore token lets the compositor auto-restore the selection.
  3. org.freedesktop.portal.Screenshot — universal fallback; may cause a brief
     compositor flash on some setups.

Dependencies:
  python3-dbus, python3-gi, gstreamer1.0-pipewire  (Ubuntu/Debian)
  gstreamer1.0-tools, gstreamer1.0-plugins-good

Restore token is saved in ~/.config/cattr/wayland-screencast-token so the
source-picker dialog is only shown once.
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

SCREENSHOT_PORTAL_TIMEOUT_MS = 12_000   # 12 s for the Screenshot portal
SCREENCAST_PORTAL_TIMEOUT_MS = 30_000   # 30 s — user may need to pick a source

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


def _capture_pipewire_frame(pipewire_fd: int, node_id: int, quality: int = 85) -> str:
    """Capture one frame from a PipeWire ScreenCast stream, return as base64 JPEG."""
    with tempfile.NamedTemporaryFile(suffix='.jpg', delete=False) as tmp:
        jpg_path = tmp.name
    try:
        result = subprocess.run(
            [
                'gst-launch-1.0', '-q',
                'pipewiresrc',
                f'fd={pipewire_fd}',
                f'target-object={node_id}',
                'num-buffers=1',
                '!', 'videoconvert',
                '!', 'jpegenc', f'quality={quality}',
                '!', 'filesink', f'location={jpg_path}',
            ],
            capture_output=True,
            timeout=10,
            pass_fds=(pipewire_fd,),
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"GStreamer PipeWire capture failed: "
                f"{result.stderr.decode(errors='replace').strip()}"
            )
        with open(jpg_path, 'rb') as f:
            return base64.b64encode(f.read()).decode()
    finally:
        if os.path.exists(jpg_path):
            os.unlink(jpg_path)


def capture_via_gnome_shell() -> str:
    """
    Use org.gnome.Shell.Screenshot with flash=False for a silent capture.
    GNOME-only (removed in GNOME 42). Raises on non-GNOME or GNOME 42+.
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


def capture_via_screencast_portal() -> str:
    """
    Use org.freedesktop.portal.ScreenCast + PipeWire for a silent capture.
    Works on GNOME 42+, KDE 5.27+, and any compositor with the ScreenCast portal.

    First run shows a one-time source-picker dialog.  After that, a restore token
    saved in ~/.config/cattr/wayland-screencast-token allows automatic restoration
    so no dialog appears.

    Returns base64-encoded JPEG string.
    """
    restore_token_path = os.path.join(
        os.environ.get('XDG_CONFIG_HOME', os.path.expanduser('~/.config')),
        'cattr',
        'wayland-screencast-token',
    )

    restore_token = None
    if os.path.exists(restore_token_path):
        try:
            with open(restore_token_path, 'r') as fh:
                restore_token = fh.read().strip() or None
        except OSError:
            pass

    bus = dbus.SessionBus()
    portal_obj = bus.get_object(
        'org.freedesktop.portal.Desktop',
        '/org/freedesktop/portal/desktop',
    )
    screencast = dbus.Interface(portal_obj, 'org.freedesktop.portal.ScreenCast')

    sender = bus.get_unique_name().replace('.', '_').replace(':', '')

    def _req(tok):
        return f'/org/freedesktop/portal/desktop/request/{sender}/{tok}'

    main_loop = GLib.MainLoop()
    state = {'node_id': None, 'session_handle': None, 'restore_token': None, 'error': None}

    # ── Step 3 callback: Start ────────────────────────────────────────────────
    def _on_start(response, results):
        if response != 0:
            state['error'] = f'ScreenCast Start failed (response={response})'
            main_loop.quit()
            return
        new_tok = str(results.get('restore_token', ''))
        if new_tok:
            state['restore_token'] = new_tok
        streams = results.get('streams', [])
        if not streams:
            state['error'] = 'ScreenCast portal returned no PipeWire streams'
            main_loop.quit()
            return
        state['node_id'] = int(streams[0][0])
        main_loop.quit()

    # ── Step 2 callback: SelectSources ───────────────────────────────────────
    def _on_select_sources(response, results):
        if response != 0:
            state['error'] = f'ScreenCast SelectSources failed (response={response})'
            main_loop.quit()
            return
        start_tok = f'cattr{_rand_token()}'
        bus.add_signal_receiver(
            _on_start,
            signal_name='Response',
            dbus_interface='org.freedesktop.portal.Request',
            path=_req(start_tok),
        )
        screencast.Start(
            state['session_handle'],
            '',
            {'handle_token': dbus.String(start_tok)},
        )

    # ── Step 1 callback: CreateSession ───────────────────────────────────────
    def _on_create_session(response, results):
        if response != 0:
            state['error'] = f'ScreenCast CreateSession failed (response={response})'
            main_loop.quit()
            return
        state['session_handle'] = str(results.get('session_handle', ''))

        sel_tok = f'cattr{_rand_token()}'
        opts = {
            'handle_token': dbus.String(sel_tok),
            'types': dbus.UInt32(1),        # MONITOR = 1
            'multiple': dbus.Boolean(False),
            'cursor_mode': dbus.UInt32(1),  # HIDDEN = 1
            'persist_mode': dbus.UInt32(2), # PERSISTENT = 2 — save restore token
        }
        if restore_token:
            opts['restore_token'] = dbus.String(restore_token)
        bus.add_signal_receiver(
            _on_select_sources,
            signal_name='Response',
            dbus_interface='org.freedesktop.portal.Request',
            path=_req(sel_tok),
        )
        screencast.SelectSources(state['session_handle'], opts)

    # ── Kick off: CreateSession ───────────────────────────────────────────────
    create_tok = f'cattr{_rand_token()}'
    session_tok = f'cattr{_rand_token()}'
    bus.add_signal_receiver(
        _on_create_session,
        signal_name='Response',
        dbus_interface='org.freedesktop.portal.Request',
        path=_req(create_tok),
    )
    screencast.CreateSession({
        'handle_token': dbus.String(create_tok),
        'session_handle_token': dbus.String(session_tok),
    })

    GLib.timeout_add(SCREENCAST_PORTAL_TIMEOUT_MS, main_loop.quit)
    main_loop.run()

    if state['error']:
        raise RuntimeError(state['error'])
    if state['node_id'] is None:
        raise RuntimeError(
            'ScreenCast portal timed out. '
            'Is xdg-desktop-portal-gnome (or -kde/-wlr) running?'
        )

    # Persist restore token for next call
    if state['restore_token']:
        try:
            os.makedirs(os.path.dirname(restore_token_path), exist_ok=True)
            with open(restore_token_path, 'w') as fh:
                fh.write(state['restore_token'])
        except OSError:
            pass

    # Get the restricted PipeWire FD for this session
    fd_variant = screencast.OpenPipeWireRemote(state['session_handle'], {})
    pipewire_fd = fd_variant.take()

    try:
        return _capture_pipewire_frame(pipewire_fd, state['node_id'])
    finally:
        try:
            os.close(pipewire_fd)
        except OSError:
            pass
        # Close the portal session to release resources
        try:
            sess_obj = bus.get_object(
                'org.freedesktop.portal.Desktop',
                state['session_handle'],
            )
            dbus.Interface(sess_obj, 'org.freedesktop.portal.Session').Close()
        except Exception:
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

    screenshot_iface.Screenshot(
        '',
        {
            'handle_token': dbus.String(req_token),
            'interactive': dbus.Boolean(False),
            'modal': dbus.Boolean(False),
        },
    )

    GLib.timeout_add(SCREENSHOT_PORTAL_TIMEOUT_MS, main_loop.quit)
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
        return _png_to_jpeg_base64(png_path)
    finally:
        try:
            os.unlink(png_path)
        except OSError:
            pass


def main():
    try:
        # 1. GNOME Shell API — silent, GNOME < 42 only
        try:
            b64 = capture_via_gnome_shell()
        except Exception:
            # 2. PipeWire ScreenCast — silent, GNOME 42+, KDE, etc.
            try:
                b64 = capture_via_screencast_portal()
            except Exception:
                # 3. Screenshot portal — universal fallback, may flash
                b64 = capture_via_screenshot_portal()
        sys.stdout.write(b64)
        sys.stdout.flush()
        sys.exit(0)
    except Exception as exc:  # pylint: disable=broad-except
        sys.stderr.write(f'wayland-capture error: {exc}\n')
        sys.exit(1)


if __name__ == '__main__':
    main()
