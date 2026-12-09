const path = require('path');
const { execFile } = require('child_process');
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

/**
 * Capture a screenshot via the XDG Desktop Portal (Wayland).
 * Spawns the bundled Python helper which uses org.freedesktop.portal.Screenshot
 * and returns a base64-encoded JPEG via stdout.
 * @returns {Promise<Buffer>} JPEG image buffer
 */
const makeWaylandScreenshot = () =>
  new Promise((resolve, reject) => {
    // wayland-capture.py must live outside the asar archive so Python can read it.
    // Electron-builder's asarUnpack puts it in app.asar.unpacked at the same relative path.
    const scriptPath = path.join(
      __dirname.replace(/(^|[/\\])app\.asar([/\\]|$)/, '$1app.asar.unpacked$2'),
      'wayland-capture.py',
    );
    const timeStart = Date.now();

    // Pass critical session env vars explicitly — Electron can strip or modify
    // them for child processes (e.g. GDK_BACKEND=x11 or cleared WAYLAND_DISPLAY).
    const childEnv = {
      ...process.env,
      // Guarantee the Wayland socket is visible to the child
      WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || 'wayland-0',
      XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE || 'wayland',
      // DBus session socket — required for portal calls
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || '',
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid ? process.getuid() : 1000}`,
      HOME: process.env.HOME || '',
      PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      // Remove any Electron-specific vars that might confuse GTK/GLib/DBus
      ELECTRON_RUN_AS_NODE: undefined,
      GDK_BACKEND: undefined,
    };
    // Drop undefined keys (can't pass undefined to child env)
    Object.keys(childEnv).forEach(k => { if (childEnv[k] === undefined) delete childEnv[k]; });

    execFile(
      'python3',
      [scriptPath],
      { timeout: 30_000, encoding: 'utf8', env: childEnv, maxBuffer: 20 * 1024 * 1024 },
      (err, stdout, stderr) => {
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

        log.debug(`Wayland screenshot captured in ${Date.now() - timeStart}ms`);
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
  // Use the XDG Desktop Portal instead (same approach as Hubstaff).
  if (isLinuxWayland()) {
    log.debug('Wayland session detected — using XDG Desktop Portal for screenshot');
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
