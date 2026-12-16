const path = require('path');
const { execFile, spawn } = require('child_process');
const { router } = require('../routes');
const Log = require('./log');
const { UIError } = require('./errors');
const EMPTY_IMAGE = require('../constants/empty-screenshot');

const log = new Log('Screenshot');

/**
 * Returns true when the app is running inside a Wayland session on Linux.
 * Both WAYLAND_DISPLAY and XDG_SESSION_TYPE are checked for broader compatibility.
 */
const isLinuxWayland = () =>
  process.platform === 'linux' &&
  (Boolean(process.env.WAYLAND_DISPLAY) ||
    process.env.XDG_SESSION_TYPE === 'wayland');

const _scriptPath = () =>
  path.join(
    __dirname.replace(/(^|[/\\])app\.asar([/\\]|$)/, '$1app.asar.unpacked$2'),
    'wayland-capture.py',
  );

const _childEnv = () => {
  const env = {
    ...process.env,
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || 'wayland-0',
    XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE || 'wayland',
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || '',
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid ? process.getuid() : 1000}`,
    HOME: process.env.HOME || '',
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.GDK_BACKEND;
  return env;
};

// ── Persistent daemon state ───────────────────────────────────────────────────

let _daemon = null;          // child_process.ChildProcess | null
let _daemonReady = false;    // true once the daemon wrote "READY"
let _daemonReadyPromise = null;
let _pendingCapture = null;  // { resolve, reject } for the in-flight capture
let _daemonReadyTimer = null; // module-level handle so stopWaylandDaemon can cancel it
let _cancelStartup = null;    // rejects the pending startup promise
let _stopCount = 0;           // bumped on every stop, so older captures know they are cancelled
let _singleShotProc = null;   // ChildProcess for an in-flight single-shot capture, killable on stop

const _cancelledError = () => new UIError(500, 'Wayland daemon stopped', 'WSCR017');

/**
 * Spawn the wayland-capture.py daemon and wait for it to signal "READY".
 * Idempotent — if a daemon is already running, returns immediately.
 */
const _ensureDaemon = () => {
  if (_daemon && _daemonReady) return _daemonReadyPromise;

  if (_daemonReadyPromise) return _daemonReadyPromise;

  _daemonReadyPromise = new Promise((resolve, reject) => {
    const proc = spawn('python3', [_scriptPath(), '--daemon'], {
      env: _childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    _daemon = proc;
    _daemonReady = false;

    // Tracks whether the startup promise has already been settled (resolved or
    // rejected) so exit/error handlers don't reject an already-resolved promise.
    let startupSettled = false;

    _cancelStartup = () => {
      if (startupSettled) return;
      startupSettled = true;
      reject(_cancelledError());
    };

    // Readiness deadline: if the daemon starts but never sends READY or ERROR:
    // (e.g., the portal permission dialog is dismissed silently), reject so the
    // caller can fall back to single-shot instead of hanging indefinitely.
    // Stored at module level so stopWaylandDaemon() can cancel it and prevent
    // a stale WSCR018 rejection from triggering a post-stop single-shot capture.
    _daemonReadyTimer = setTimeout(() => {
      _daemonReadyTimer = null;
      if (startupSettled) return;
      startupSettled = true;
      _daemonReadyPromise = null;
      reject(new UIError(500, 'Wayland daemon did not send READY within timeout', 'WSCR018'));
    }, 20_000);

    let lineBuffer = '';

    proc.stdout.on('data', chunk => {
      // Ignore stdout from a daemon that has already been replaced.
      if (proc !== _daemon) return;
      lineBuffer += chunk.toString();
      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop(); // keep incomplete last line

      for (const line of lines) {
        if (!line) continue;

        if (!_daemonReady) {
          if (line === 'READY') {
            clearTimeout(_daemonReadyTimer);
            _daemonReadyTimer = null;
            _daemonReady = true;
            startupSettled = true;
            resolve();
          } else if (line.startsWith('ERROR:')) {
            clearTimeout(_daemonReadyTimer);
            _daemonReadyTimer = null;
            const err = new UIError(500, `Wayland daemon setup failed: ${line.slice(7)}`, 'WSCR010');
            startupSettled = true;
            _daemonReadyPromise = null;
            reject(err);
          }
          continue;
        }

        // Daemon is ready — this line is a capture response
        if (_pendingCapture) {
          const { resolve: res, reject: rej } = _pendingCapture;
          _pendingCapture = null;
          if (line.startsWith('ERROR:')) {
            rej(new UIError(500, `Wayland daemon capture failed: ${line.slice(7)}`, 'WSCR011'));
          } else {
            res(Buffer.from(line, 'base64'));
          }
        }
      }
    });

    proc.stderr.on('data', chunk => {
      log.debug(`wayland-capture daemon stderr: ${chunk.toString().trim()}`);
    });

    proc.on('exit', (code, signal) => {
      // Ignore exit from a replaced daemon — only the current daemon owns module state.
      if (proc !== _daemon) return;
      clearTimeout(_daemonReadyTimer);
      _daemonReadyTimer = null;
      log.debug(`wayland-capture daemon exited (code=${code}, signal=${signal})`);
      _daemon = null;
      _daemonReady = false;
      _daemonReadyPromise = null;
      if (!startupSettled) {
        startupSettled = true;
        reject(new UIError(500, `Wayland daemon exited before READY (code=${code})`, 'WSCR016'));
      }
      if (_pendingCapture) {
        const { reject: rej } = _pendingCapture;
        _pendingCapture = null;
        rej(new UIError(500, 'Wayland daemon exited unexpectedly', 'WSCR012'));
      }
    });

    proc.on('error', err => {
      if (proc !== _daemon) return;
      clearTimeout(_daemonReadyTimer);
      _daemonReadyTimer = null;
      log.error('WSCR013', `Failed to spawn wayland-capture daemon: ${err.message}`, true);
      _daemon = null;
      _daemonReady = false;
      _daemonReadyPromise = null;
      if (!startupSettled) {
        startupSettled = true;
        reject(new UIError(500, `Wayland daemon spawn error: ${err.message}`, 'WSCR013'));
      }
      if (_pendingCapture) {
        const { reject: rej } = _pendingCapture;
        _pendingCapture = null;
        rej(new UIError(500, `Wayland daemon spawn error: ${err.message}`, 'WSCR013'));
      }
    });
  });

  return _daemonReadyPromise;
};

/**
 * Stop the persistent daemon cleanly (call when tracking stops).
 */
const stopWaylandDaemon = () => {
  // Cancel captures started before this stop, even if the daemon already exited.
  _stopCount += 1;
  if (_singleShotProc) {
    _singleShotProc.kill();
    _singleShotProc = null;
  }
  if (!_daemon) return;
  // Cancel the startup deadline so a stale WSCR018 rejection can't trigger a
  // post-stop single-shot capture after the daemon is detached.
  if (_daemonReadyTimer) {
    clearTimeout(_daemonReadyTimer);
    _daemonReadyTimer = null;
  }
  // Settle a startup still waiting for READY, otherwise its capture never finishes.
  if (_cancelStartup) {
    _cancelStartup();
    _cancelStartup = null;
  }
  // Reject any in-flight capture so its caller doesn't hang after the daemon stops.
  if (_pendingCapture) {
    const { reject: rej } = _pendingCapture;
    _pendingCapture = null;
    rej(_cancelledError());
  }
  try {
    _daemon.stdin.write('quit\n');
    _daemon.stdin.end();
  } catch (_) {
    _daemon.kill();
  }
  _daemon = null;
  _daemonReady = false;
  _daemonReadyPromise = null;
};

/**
 * Capture a screenshot via the persistent Wayland daemon.
 * Falls back to single-shot if the daemon can't be started.
 * Rejects with WSCR017, without any fallback, if tracking stops meanwhile.
 * @returns {Promise<Buffer>} JPEG image buffer
 */
const makeWaylandScreenshot = async () => {
  const timeStart = Date.now();
  const stopCountAtStart = _stopCount;

  const throwIfStopped = () => {
    if (stopCountAtStart !== _stopCount) throw _cancelledError();
  };

  // An image taken after tracking stopped must not be requested or returned.
  // The check runs in finally, so a failure after stop is a cancellation too.
  const fallbackToSingleShot = async () => {
    throwIfStopped();
    try {
      return await makeWaylandScreenshotSingleShot();
    } finally {
      throwIfStopped();
    }
  };

  try {
    await _ensureDaemon();
  } catch (daemonErr) {
    throwIfStopped();
    log.warning(`Wayland daemon unavailable (${daemonErr.message}), falling back to single-shot`);
    return fallbackToSingleShot();
  }

  throwIfStopped();

  return new Promise((resolve, reject) => {
    if (_pendingCapture) {
      // Another capture is already in flight — wait for the daemon to be free.
      // For simplicity, fall back to single-shot rather than queuing.
      reject(new UIError(500, 'Wayland daemon is busy', 'WSCR014'));
      return;
    }
    _pendingCapture = { resolve, reject };
    try {
      _daemon.stdin.write('capture\n');
    } catch (err) {
      _pendingCapture = null;
      reject(new UIError(500, `Failed to send capture request: ${err.message}`, 'WSCR015'));
    }
  }).catch(async err => {
    throwIfStopped();
    log.warning(`Daemon capture failed (${err.message}), falling back to single-shot`);
    return fallbackToSingleShot();
  }).then(buf => {
    log.debug(`Wayland screenshot (daemon) captured in ${Date.now() - timeStart}ms`);
    return buf;
  });
};

/**
 * Single-shot fallback: spawn wayland-capture.py once per screenshot.
 * Causes the GNOME recording indicator to flash on each call.
 * @returns {Promise<Buffer>} JPEG image buffer
 */
const makeWaylandScreenshotSingleShot = () =>
  new Promise((resolve, reject) => {
    const timeStart = Date.now();
    _singleShotProc = execFile(
      'python3',
      [_scriptPath()],
      { timeout: 50_000, encoding: 'utf8', env: _childEnv(), maxBuffer: 20 * 1024 * 1024 },
      (err, stdout, stderr) => {
        _singleShotProc = null;
        if (err) {
          const msg = stderr ? stderr.trim() : err.message;
          log.error('WSCR001', `Wayland portal screenshot failed: ${msg}`, true);
          reject(new UIError(500, `Wayland screenshot failed: ${msg}`, 'WSCR001'));
          return;
        }

        const b64 = stdout.trim();
        if (!b64) {
          log.error('WSCR002', 'Wayland portal returned empty screenshot');
          reject(new UIError(500, 'Wayland portal returned empty screenshot', 'WSCR002'));
          return;
        }

        log.debug(`Wayland screenshot (single-shot) captured in ${Date.now() - timeStart}ms`);
        resolve(Buffer.from(b64, 'base64'));
      },
    );
  });

/**
 * Mockup for screenshot capture function
 * @returns {Buffer} White pseudo-screenshot
 */
const makeScreenshotMockup = () => new Promise(resolve => {

  if (process.env.AT_MOCK_SCR_DELAY !== 'yes') {

    resolve(EMPTY_IMAGE);
    return;

  }

  const delay = (Math.random() * Math.random() * 5000);
  log.debug(`Delaying capture for ${Math.round(delay)}ms`);
  setTimeout(() => resolve(EMPTY_IMAGE), delay);

});

/**
 * Makes screenshot
 * @async
 * @returns {Promise<Buffer>} Captured screenshot
 */
const makeScreenshot = () => {

  // On Linux Wayland, desktopCapturer produces black frames.
  // Use the persistent daemon (keeps session open → no per-capture blink) or
  // fall back to single-shot XDG portal if the daemon is unavailable.
  if (isLinuxWayland()) {
    return makeWaylandScreenshot();
  }

  // Standard path: delegate to the renderer via desktopCapturer (X11 / macOS / Windows)
  return Promise.resolve()

    // Requesting screenshots
    .then(async () => {

      const timeStart = Date.now();
      const res = await router.request('misc/capture-screenshot', {});

      // Unsuccessful capture status
      if (res.code !== 200) {

        log.error(`ESCR501-${res.code}`, `Error in response from screenshot capture request: ${JSON.stringify(res.body)}`, true);
        throw new UIError(res.code, `Error during screenshot capture request: ${res.body}`, `ESCR501-${res.code}`);

      }

      // Capture request doesn't contain any screenshots
      if (!res.body.screenshot)
        throw new UIError(500, 'No screenshots were captured', 'ESCR502');

      // Checking screenshot header
      if (res.body.screenshot.indexOf('data:image/jpeg;base64,') !== 0) {

        log.error('ESCR503', 'Incorrect screenshot data URL signature received');
        throw new UIError(500, 'Fetched screenshot with incorrect signature', 'ESCR503');

      }

      // Remove Data URL header and create buffer
      const screenshot = Buffer.from(res.body.screenshot.substring(23), 'base64');

      log.debug(`Captured in ${(Date.now() - timeStart)}ms`);
      return screenshot;

    });

};

/**
 * Screenshot capturing function
 */
module.exports.makeScreenshot = (process.env.AT_MOCK_SCR === 'yes') ? makeScreenshotMockup : makeScreenshot;
module.exports.stopWaylandDaemon = stopWaylandDaemon;
