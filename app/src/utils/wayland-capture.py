#!/usr/bin/env python3
"""
Capture a screenshot on GNOME/KDE Wayland without a screen flash.

Modes:
  (default)   Single-shot: capture one frame, write base64 JPEG to stdout, exit.
  --daemon    Persistent session: open a PipeWire ScreenCast session once, then
              read "capture\\n" lines from stdin and write one base64 JPEG line
              per request to stdout.  The recording indicator appears only once
              (when the session opens) instead of flashing on every capture.
              Write "quit\\n" or close stdin to exit cleanly.

Single-shot strategy (tried in order):
  1. org.gnome.Shell.Screenshot with flash=False — silent, GNOME < 42 only.
  2. org.freedesktop.portal.ScreenCast + PipeWire — silent after first run
     (restore token avoids the source-picker dialog).
  3. org.freedesktop.portal.Screenshot — last resort; causes a brief compositor
     flash on GNOME 42+.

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
        "Install with: sudo apt install python3-dbus python3-gi gir1.2-glib-2.0 "
        "gstreamer1.0-tools gstreamer1.0-plugins-good gstreamer1.0-pipewire\n"
    )
    sys.exit(2)

SCREENSHOT_PORTAL_TIMEOUT_MS = 12_000   # 12 s for the Screenshot portal
# 15 s is enough for automated session restore (no source picker); first-time
# source selection is only needed once — after that the restore token is used.
# Keeping this below (Node timeout − GStreamer budget) leaves room for the
# Screenshot portal fallback to complete before the parent process is killed.
SCREENCAST_PORTAL_TIMEOUT_MS = 15_000

# Must be set before any SessionBus() calls
dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)

RESTORE_TOKEN_PATH = os.path.join(
    os.environ.get('XDG_CONFIG_HOME', os.path.expanduser('~/.config')),
    'cattr',
    'wayland-screencast-token',
)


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


def _get_node_serial(node_id: int) -> str:
    """
    Return the object.serial for a PipeWire node.

    GStreamer's pipewiresrc requires the stream serial (not the global node ID)
    as target-object when connecting via a restricted ScreenCast FD.  The
    portal returns the global node ID; pw-cli gives us the serial.
    """
    result = subprocess.run(
        ['pw-cli', 'info', str(node_id)],
        capture_output=True, text=True, timeout=5,
    )
    for line in result.stdout.splitlines():
        if 'object.serial' in line:
            # line looks like:   *   object.serial = "573"
            return line.split('=')[1].strip().strip('"')
    raise RuntimeError(f'Could not find object.serial for PipeWire node {node_id}')


def _capture_pipewire_frame(pipewire_fd: int, node_id: int, quality: int = 85) -> str:
    """Capture one frame from a PipeWire ScreenCast stream, return as base64 JPEG."""
    # GStreamer pipewiresrc requires the stream serial, not the global node ID,
    # when connecting via a restricted ScreenCast FD.
    serial = _get_node_serial(node_id)

    with tempfile.NamedTemporaryFile(suffix='.jpg', delete=False) as tmp:
        jpg_path = tmp.name
    try:
        result = subprocess.run(
            [
                'gst-launch-1.0', '-q',
                'pipewiresrc',
                f'fd={pipewire_fd}',
                f'target-object={serial}',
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


def _load_restore_token():
    if os.path.exists(RESTORE_TOKEN_PATH):
        try:
            with open(RESTORE_TOKEN_PATH, 'r') as fh:
                return fh.read().strip() or None
        except OSError:
            pass
    return None


def _save_restore_token(token):
    if not token:
        return
    try:
        os.makedirs(os.path.dirname(RESTORE_TOKEN_PATH), exist_ok=True)
        with open(RESTORE_TOKEN_PATH, 'w') as fh:
            fh.write(token)
    except OSError:
        pass


def _open_screencast_session(bus, screencast, restore_token=None):
    """
    Open a PipeWire ScreenCast session and return (session_handle, node_id,
    pipewire_fd, new_restore_token).  Raises on failure.
    """
    sender = bus.get_unique_name().replace('.', '_').replace(':', '')

    def _req(tok):
        return f'/org/freedesktop/portal/desktop/request/{sender}/{tok}'

    main_loop = GLib.MainLoop()
    state = {
        'node_id': None,
        'session_handle': None,
        'restore_token': None,
        'error': None,
    }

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

    _save_restore_token(state['restore_token'])

    fd_variant = screencast.OpenPipeWireRemote(state['session_handle'], {})
    pipewire_fd = fd_variant.take()

    return state['session_handle'], state['node_id'], pipewire_fd, state['restore_token']


def capture_via_screencast_portal() -> str:
    """
    Use org.freedesktop.portal.ScreenCast + PipeWire for a single-shot capture.
    Opens a session, grabs one frame, closes the session.
    Returns base64-encoded JPEG string.
    """
    restore_token = _load_restore_token()

    bus = dbus.SessionBus()
    portal_obj = bus.get_object(
        'org.freedesktop.portal.Desktop',
        '/org/freedesktop/portal/desktop',
    )
    screencast = dbus.Interface(portal_obj, 'org.freedesktop.portal.ScreenCast')

    session_handle, node_id, pipewire_fd, _ = _open_screencast_session(
        bus, screencast, restore_token
    )

    try:
        return _capture_pipewire_frame(pipewire_fd, node_id)
    finally:
        try:
            os.close(pipewire_fd)
        except OSError:
            pass
        try:
            sess_obj = bus.get_object(
                'org.freedesktop.portal.Desktop',
                session_handle,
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


def run_daemon():
    """
    Persistent daemon mode (--daemon flag).

    Opens a PipeWire ScreenCast session once — the GNOME recording indicator
    appears at this point and stays on while the daemon runs.  Then reads lines
    from stdin:
      "capture\\n"  → capture one frame, write base64 JPEG + "\\n" to stdout
      "quit\\n"     → close session and exit 0

    EOF on stdin also triggers a clean shutdown.

    On error during setup, writes "ERROR: <msg>\\n" to stdout and exits 1.
    On per-capture error, writes "ERROR: <msg>\\n" to stdout (caller retries
    or falls back).
    """
    restore_token = _load_restore_token()

    bus = dbus.SessionBus()
    portal_obj = bus.get_object(
        'org.freedesktop.portal.Desktop',
        '/org/freedesktop/portal/desktop',
    )
    screencast = dbus.Interface(portal_obj, 'org.freedesktop.portal.ScreenCast')

    try:
        session_handle, node_id, pipewire_fd, _ = _open_screencast_session(
            bus, screencast, restore_token
        )
    except Exception as exc:
        sys.stdout.write(f'ERROR: {exc}\n')
        sys.stdout.flush()
        sys.exit(1)

    # Signal Node.js that the session is ready
    sys.stdout.write('READY\n')
    sys.stdout.flush()

    try:
        for line in sys.stdin:
            cmd = line.strip()
            if cmd == 'quit':
                break
            if cmd == 'capture':
                try:
                    b64 = _capture_pipewire_frame(pipewire_fd, node_id)
                    sys.stdout.write(b64 + '\n')
                except Exception as exc:
                    sys.stdout.write(f'ERROR: {exc}\n')
                sys.stdout.flush()
    finally:
        try:
            os.close(pipewire_fd)
        except OSError:
            pass
        try:
            sess_obj = bus.get_object(
                'org.freedesktop.portal.Desktop',
                session_handle,
            )
            dbus.Interface(sess_obj, 'org.freedesktop.portal.Session').Close()
        except Exception:
            pass


def main():
    if '--daemon' in sys.argv:
        run_daemon()
        return

    try:
        # 1. GNOME Shell API — silent, GNOME < 42 only
        try:
            b64 = capture_via_gnome_shell()
        except Exception:
            # 2. PipeWire ScreenCast — truly silent on GNOME 42+; first run shows
            #    a one-time source-picker dialog, subsequent runs use the restore token
            try:
                b64 = capture_via_screencast_portal()
            except Exception:
                # 3. Screenshot portal — last resort; causes a brief compositor flash
                #    on GNOME 42+ but works without a prior ScreenCast session
                b64 = capture_via_screenshot_portal()
        sys.stdout.write(b64)
        sys.stdout.flush()
        sys.exit(0)
    except Exception as exc:  # pylint: disable=broad-except
        sys.stderr.write(f'wayland-capture error: {exc}\n')
        sys.exit(1)


if __name__ == '__main__':
    main()
