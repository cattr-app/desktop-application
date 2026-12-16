const path = require('path');
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const { powerMonitor } = require('electron');
const Log = require('../utils/log');
const { Task, Project } = require('../models').db.models;
const { Ticker } = require('../utils/ticker');
const { UIError } = require('../utils/errors');
const OfflineMode = require('./offline-mode');
const Screenshot = require('../utils/screenshot');
const Authentication = require('./authentication');
const TimeController = require('../controller/time');
const TaskController = require('../controller/tasks');
const eventCounter = require('../utils/event-counter');
const heartbeatMonitor = require('../utils/heartbeat-monitor');
const IntervalsController = require('../controller/time-intervals');
const trackingFeature = require('../controller/tracking-features');
const activeWindow = require('./active-window');
const ScreenshotsState = require('../constants/ScreenshotsState')

const log = new Log('TaskTracker');

/**
 * On GNOME Wayland, Electron's powerMonitor.getSystemIdleTime() always returns 0.
 * It uses X11's XScreenSaverQueryInfo via XWayland, but Wayland input events never
 * flow through XWayland, so the X11 idle counter never increments.
 * This helper uses GNOME Mutter's DBus IdleMonitor instead, which correctly tracks
 * idle time regardless of whether input came from Wayland or X11 clients.
 * Falls back to powerMonitor on X11, macOS, and Windows.
 * @returns {Promise<number>} System idle time in seconds
 */
// Resolved path to the wayland-idle.py helper (outside asar archive)
const _waylandIdleScript = path.join(
  __dirname.replace('app.asar', 'app.asar.unpacked'),
  '../utils/wayland-idle.py',
);

const _isLinuxWayland = () =>
  process.platform === 'linux' &&
  (Boolean(process.env.WAYLAND_DISPLAY) || process.env.XDG_SESSION_TYPE === 'wayland');

/**
 * Return idle time in seconds using Mutter's IdleMonitor DBus API via Python.
 *
 * We use Python (not gdbus) and intentionally omit DISPLAY from the child env.
 * When an Electron child process inherits DISPLAY=:0, some glib/GTK libraries
 * open an X11 connection on startup, which Mutter counts as "user activity" and
 * resets the idle timer to 0. Without DISPLAY the child is a pure D-Bus client
 * and does not affect the idle counter.
 */
const getIdleTimeSecs = () => {
  if (_isLinuxWayland()) {
    return new Promise(resolve => {
      // Minimal env: only D-Bus and PATH — no DISPLAY, no GTK vars
      const childEnv = {
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || '',
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR
          || `/run/user/${process.getuid ? process.getuid() : 1000}`,
        HOME: process.env.HOME || '',
        PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      };

      execFile(
        'python3',
        [_waylandIdleScript],
        { timeout: 2000, encoding: 'utf8', env: childEnv },
        (err, stdout, stderr) => {
          if (err) {
            log.debug(`wayland-idle.py failed (falling back to powerMonitor): ${stderr || err.message}`);
            resolve(powerMonitor.getSystemIdleTime());
            return;
          }
          const secs = parseInt(stdout.trim(), 10);
          resolve(Number.isFinite(secs) ? secs : powerMonitor.getSystemIdleTime());
        },
      );
    });
  }
  return Promise.resolve(powerMonitor.getSystemIdleTime());
};

class TaskTracker extends EventEmitter {

  constructor() {

    super();

    /**
     * Tracker status (active or not)
     * @type {Boolean}
     */
    this.active = false;

    /**
     * Identity of the current tracking session.
     * Incremented when a session ends, so captures still in flight can detect it.
     * @type {Number}
     */
    this.trackingSessionId = 0;

    /**
     * Designated time counter (ticker)
     * @type {Ticker}
     */
    this.ticker = new Ticker();

    /**
     * Duration of activity proof countdown popup
     * @type {Number} Amount of seconds given to prove activity
     */
    this.activityProofDuration = 60;

    /**
     * Current tracking task
     * @type {Model<Task>|null}
     */
    this.currentTask = null;

    /**
     * Previous (last tracked) task
     * @type {Model<Task>|null}
     */
    this.previousTask = null;

    /**
     * Identifier of inactivity detection timer
     * @type {Number|null}
     */
    this.inactivityDetectionTimerId = null;

    /**
     * Generation counter for the inactivity detector.
     * Incremented when the detector is stopped so stale async results are discarded.
     * @type {Number}
     */
    this.inactivityDetectorGeneration = 0;

    /**
     * Idle time (seconds) at the moment inactivity was detected.
     * Used to calculate how much working time to push before stopping.
     * @type {Number}
     */
    this._idleSecsAtDetection = 0;

    /**
     * Timestamp (ms) when the activity-proof popup was shown.
     * Used to calculate the actual popup elapsed time so we don't
     * over-deduct when the user clicks before the full countdown expires.
     * @type {Number}
     */
    this._activityProofStartedAt = 0;
    this._ticksAtProofStart = 0;

    /**
     * Guard flag to prevent re-entrant handling of activity-proof-result.
     * Both the backend timeout and the renderer countdown can fire the event
     * at nearly the same time; without this guard the async handler would run
     * twice and emit tickDecrement twice.
     * @type {Boolean}
     */
    this._activityProofHandling = false;

    /**
     * Identifier of timer, responsible for negative prove result of activity popup
     * @type {Number|null}
     */
    this.activityProofTimeoutTimerId = null;

    /**
     * Inactivity tracking timeout (i.e., how many seconds of inactivity is allowed)
     * @type {Number|null} Inactivity timeout in seconds
     */
    this.inactivityTimeLimit = null;

    /**
     * Time between interval capture and send
     * @type {Number|null} Amount of seconds between interval capture
     */
    this.captureInterval = null;

    /**
     * Properties of active (currently tracked) interval
     * @type {Object}
     */
    this.currentInterval = {

      /**
       * Timestamp of beggining of this interval
       * @type {Date|null}
       */
      startedAt: null,

      /**
       * Flag indicates does this interval being paused / interrupted
       * @type {Boolean}
       */
      everPaused: false,

    };

    /**
     * Amount of time, tracked to active task for today
     * @type {Number|null}
     */
    this.currentTaskTimeTrackedToday = null;

    /**
     * Handles result of activity proving verification round
     */
    this.on('activity-proof-result', async result => {

      // Prevent double-handling: both the backend timeout and the renderer's
      // countdown watcher can fire this event at nearly the same moment.
      // Without this guard the async handler would run twice, emitting
      // activity-proof-result-not-accepted (and therefore tickDecrement) twice.
      if (this._activityProofHandling) {
        log.debug('Ignored duplicate activity-proof-result event');
        return;
      }
      this._activityProofHandling = true;

      try {

        // Disarm kill-switch/timeout keeper of this prove request
        if (this.activityProofTimeoutTimerId) {

          clearTimeout(this.activityProofTimeoutTimerId);
          this.activityProofTimeoutTimerId = null;

        }

        // Soft-fail if tracker is not active
        if (!this.active)
          return;

        // Keep tracking, if request has been proven
        if (result) {

          // Dispatch activity proven event
          log.debug('Activity proven by interactive popup');
          this.emit('activity-proof-result-accepted', true);

          // Re-read user settings so a changed inactivity timeout takes effect
          // immediately after the popup, without requiring a tracker restart.
          Authentication.getCurrentUser(true)
            .then(user => {
              if (!this.active) return; // tracking stopped before response arrived
              this.inactivityTimeLimit = user.inactivityTimeout * 60;
              this.captureInterval = user.screenshotsInterval * 60;
            })
            .catch(() => {});

          // Start inactivity detection
          this.startInactivityDetection();
          return;

        }

        // Calculate dead time (idle + popup elapsed) BEFORE emitting the event so
        // the renderer receives the correct lost amount. Using actual popup elapsed
        // time avoids over-deducting when the user clicks before the countdown ends.
        const actualProofTicks = this._ticksAtProofStart > 0
          ? Math.max(0, this.ticker.ticks - this._ticksAtProofStart)
          : this.activityProofDuration;
        const actualProofSecs = actualProofTicks;
        const totalIdleSecs = this._idleSecsAtDetection + actualProofSecs;
        const workingTicks = Math.max(0, this.ticker.ticks - totalIdleSecs);
        // Pass only the truly discarded ticks (idle + popup) so the renderer
        // subtracts the right amount and shows the correct main-timer total.
        const actualLostTicks = this.ticker.ticks - workingTicks;

        const proofTask = this.currentTask;

        log.debug('Activity is not confirmed via interactive popup, stopping tracker');
        this.emit('activity-proof-result-not-accepted', {
          duration: actualLostTicks,
          task: { id: this.currentTask.id, name: this.currentTask.name },
        });

        // Stop the ticker before awaiting the partial capture so no concurrent
        // interval-capture event fires while the network request is in flight.
        this.ticker.stop(true);

        if (workingTicks >= 1 && this.currentInterval.startedAt) {
          const workingEndAt = new Date(this.currentInterval.startedAt.getTime() + workingTicks * 1000);
          // Bound the upload: a server that accepts the connection but never responds
          // would otherwise leave stop(false) pending forever. If we time out, the
          // in-flight request continues in background — if the server eventually
          // responds the interval is saved; if the connection later fails, the SDK's
          // own error path triggers backupInterval for a deferred retry.
          const captureOrTimeout = Promise.race([
            this.captureCurrentInterval(workingTicks, this.currentInterval.startedAt, workingEndAt),
            new Promise(resolve => setTimeout(resolve, 30_000)),
          ]);
          await captureOrTimeout.catch(err => log.error('Failed to push partial interval before inactivity stop', err));
        }

        // Only stop the original session — a manual stop+restart may have swapped tasks.
        if (this.active && this.currentTask === proofTask)
          await this.stop(false);

      } finally {
        this._activityProofHandling = false;
      }

    });

    /**
     * Handles each tick of ticker
     */
    this.ticker.on('tick', () => {

      // Increment time tracked for current task
      this.currentTaskTimeTrackedToday += 1;

      // Dispatch tick event into tracker context
      this.emit('tick', this.currentTaskTimeTrackedToday);
      this.emit('tick-relative', this.ticker.ticks);

      // Dispatch interval capture transactional event, if it is the right time.
      // Using >= instead of === so that a mid-session captureInterval reduction
      // (from a user settings change) still fires the next capture on time.
      // Guard captureInterval > 0 so a zero/null value doesn't fire every tick.
      if (this.captureInterval > 0 && this.ticker.ticks >= this.captureInterval)
        this.emit('interval-capture');

    });

    /**
     * Handles "interval-removed" event from some other source
     */
    this.on('interval-removed', async interval => {

      // Commit subtractioned interval time
      await TimeController.saveTrackedTime(interval.task.id, interval.duration, 'subtract');

      // Subtract time from local buffer, if this interval is rely on current task
      if (this.currentTask && this.currentTask.id === interval.task.id) {

        this.currentTaskTimeTrackedToday -= interval.duration;

        // Keep tracked time gte than zero, in case of some unpredicted deviations
        if (this.currentTaskTimeTrackedToday < 0)
          this.currentTaskTimeTrackedToday = 0;

      }

    });

    /**
     * Handles the "interval-capture" transactional event
     */
    this.on('interval-capture', async () => {

      // A proof dialog is open: skip the reset so the inactivity handler can
      // read the unmodified ticker when the proof resolves. The >= guard in the
      // tick handler ensures this event fires again once the proof is dismissed.
      if (this._activityProofHandling) {
        log.debug('Deferred interval-capture: activity proof is pending');
        return;
      }

      // Saving current ticks counter value, then reset the ticker
      const { ticks } = this.ticker;
      this.ticker.reset();

      // Capture & push interval
      this.captureCurrentInterval(ticks, this.currentInterval.startedAt, new Date());

      // Recalculate new interval startAt
      const newStartAt = new Date();
      newStartAt.setSeconds(newStartAt.getSeconds() + 1);

      // Reset currentInterval properties
      this.currentInterval.startedAt = new Date(newStartAt);
      this.currentInterval.everPaused = false;

      log.debug('Interval captured by timer request');

    });

    /**
     * Handle active window change
     */
    activeWindow.on('updated', async window => {

      try {

        await IntervalsController.pushActiveApplicationUpdate(window);
        log.debug('Active window change event sent');

      } catch (err) {

        log.error('Error occured during current app usage update', err, true);

      }

    });

  }

  /**
   * Current tracking status (is task tracking active right now)
   * @type {Boolean}
   */
  get isActive() {

    return Boolean(this.active);

  }

  /**
   * Updates tracker status
   * @param {*} status
   */
  setTrackerStatus(status) {

    this.active = Boolean(status);
    OfflineMode.setTrackerStatus(status);

  }

  /**
   * Starts inactivity detection
   * @returns {Number} ID of corresponding inactivity detection timer
   */
  startInactivityDetection() {

    // Restrict more than one inactivity detectors at a time
    if (this.inactivityDetectionTimerId)
      throw new UIError(500, 'Reject request to spawn overlapping inactivity detector');

    // Starts new interval timer to check idle time each second.
    // getIdleTimeSecs() is async (DBus call on Wayland), so guard against overlapping checks
    // and against stale results arriving after the detector has been stopped.
    let _idleCheckInProgress = false;
    const _myGeneration = ++this.inactivityDetectorGeneration;
    this.inactivityDetectionTimerId = setInterval(async () => {

      if (_idleCheckInProgress) return;
      _idleCheckInProgress = true;

      try {
        // Get system idle time counter (Wayland-aware)
        const currentIdleTime = await getIdleTimeSecs();

        // Discard result if the detector was stopped or restarted while we were awaiting
        if (this.inactivityDetectorGeneration !== _myGeneration) return;

        // Handle inactivity, if system idle time is over the limit for this account
        if (currentIdleTime > this.inactivityTimeLimit) {

          // Record idle duration so we can calculate working time later
          this._idleSecsAtDetection = currentIdleTime;

          // Invalidate this generation so any in-flight awaits are ignored
          this.inactivityDetectorGeneration++;

          // Dispatch corresponding event
          this.emit('inactivity-detected');

          // Trigger inactivity detection routine
          this.triggerInactivityDetection();

          // Stops this interval timer
          clearInterval(this.inactivityDetectionTimerId);
          this.inactivityDetectionTimerId = null;

        }
      } finally {
        _idleCheckInProgress = false;
      }

    }, 1000);

    return this.inactivityDetectionTimerId;

  }

  /**
   * Stops inactivity detection
   * @returns {Boolean} True, if everything is OK. False if soft-failed.
   */
  stopInactivityDetection() {

    // Soft-fail if inactivity detector is not running
    if (!this.inactivityDetectionTimerId)
      return false;

    // Invalidate the current generation so any in-flight async idle check is discarded
    this.inactivityDetectorGeneration++;

    // Stop interval timer, then clear detection timer ID
    clearInterval(this.inactivityDetectionTimerId);
    this.inactivityDetectionTimerId = null;
    return true;

  }

  /**
   * Routine, triggers on inactivity detection
   */
  triggerInactivityDetection() {

    log.debug('Inactivity detected, emit activity proof request');

    // Record when the proof popup was shown so we can calculate the actual
    // elapsed popup time (not the maximum countdown) when the user responds.
    this._activityProofStartedAt = Date.now();
    this._ticksAtProofStart = this.ticker.ticks;

    // Dispatch activity proof request event
    this.emit('activity-proof-request', this.activityProofDuration * 1000);

    // Starting kill-switch / timeout for activity proof
    // If activity won't be verified within allowed time, this
    // timeout will report "false" verification result
    this.activityProofTimeoutTimerId = setTimeout(
      () => this.emit('activity-proof-result', false),
      (this.activityProofDuration + 1) * 1000,
    );

  }

  /**
   * Pause ticker & inactivity detector
   * For example, this method invokes by power-manager to keep tracker state correct
   * between sleep or hybernation procedures
   */
  async pauseTicker() {

    // Pausing ticker
    if (!this.ticker.paused)
      this.ticker.pause();

    // Stopping inactivity detector
    this.stopInactivityDetection();

    // Mark interval as interrupted
    if (this.active)
      this.currentInterval.everPaused = true;

  }

  /**
   * Resume ticker & inactivity detection after pause
   */
  async resumeTicker() {

    // Starting tracker
    if (this.ticker.paused)
      this.ticker.resume();

    // Starting inactivity detector
    this.startInactivityDetection();

  }

  /**
   * Starts tracking
   * @async
   * @param {String} [taskId] UUID of task to track (default: last tracked task)
   */
  async start(taskId) {

    // Action to dispatch (task "started" or "switched")
    let action = null;

    // Handle re-start of last tracked task case
    if (typeof taskId !== 'string') {

      // Fail if tracker is already active
      if (this.active || this.currentTask)
        throw new UIError(500, 'Overlapping tracker start request rejected');

      // Fail if there is nothing to switch back to
      if (!this.previousTask)
        throw new UIError(500, 'Tracker re-start request rejected due to lack of previous task');

      // Set previous task as current
      this.currentTask = this.previousTask;
      action = 'started';

    } else {

      // Getting task by defined UUID
      const task = await Task.findByPk(taskId, {include: {model: Project}});
      if (!task)
        throw new UIError(500, `Tracker start request rejected due to inability to find a task with id: ${taskId}`);

      // If tracker is active, initialise task switching
      if (this.active && this.currentTask) {

        // Dispatch switching event with target task info
        action = 'switched';
        this.emit('switching', { from: this.currentTask.id, to: task.id });

        // Stopping current task
        await this.stop(true, false);

      } else {

        // Dispatch "started" event when tracker start-up routine will be finished
        action = 'started';

      }

      // Set target task as current one
      this.currentTask = task;

    }

    // Fetch fresh user properties from the API when starting the tracker so changes
    // made in the web UI take effect immediately. Use a 5 s timeout and fall back to
    // the cached user to avoid blocking tracker start if the network is slow.
    const currentUser = await Promise.race([
      Authentication.getCurrentUser(true),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
    ]).catch(() => Authentication.getCurrentUser());
    this.inactivityTimeLimit = currentUser.inactivityTimeout * 60;
    this.captureInterval = currentUser.screenshotsInterval * 60;

    // Populate necessary properties
    this.currentInterval.startedAt = new Date();
    this.currentInterval.everPaused = false;
    this.currentTaskTimeTrackedToday = await TaskController.getTaskTodayTime(this.currentTask.id);

    // Recalculate interval's start time if we're switching between tasks
    if (action === 'switched') {

      // Recalculate new interval startAt
      const newStartAt = new Date();
      newStartAt.setSeconds(newStartAt.getSeconds() + 1);
      this.currentInterval.startedAt = new Date(newStartAt);

    }

    // Enable inactivity detection
    this.startInactivityDetection();

    // Enable event counter
    eventCounter.start();

    // Enable heartbeat
    if (!OfflineMode.enabled)
      heartbeatMonitor.start();
    else
      log.debug('Skipping heartbeat enabling, since we\'re offline');

    // Reset & start time counter
    this.ticker.reset();
    this.ticker.start();

    // Enable active window tracking
    const trackingFeatures = await trackingFeature.getCurrentFeatures();
    if (trackingFeatures.includes('APP_MONITORING'))
      activeWindow.start();

    // Dispatch corresponding event
    this.setTrackerStatus(true);
    this.emit(action, this.currentTask.id);
    log.debug(`Started task "${this.currentTask.name}" with ${this.captureInterval}s capture interval, inactivity limit ${this.inactivityTimeLimit}s`);

  }

  /**
   * Stops tracking
   * @async
   * @param {Boolean} [pushInterval = true] Will this interval be pushed to backend?
   * @param {Boolean} [emitEvent = true] Will 'stopping' and 'stopped' events be dispatched?
   */
  async stop(pushInterval = true, emitEvent = true) {

    // Soft-fail if tracker is not active
    if (!this.active)
      return false;

    // Dispatch transactional event
    if (emitEvent)
      this.emit('stopping');

    // Stop active window tracking if active
    if (activeWindow.active)
      activeWindow.stop();

    // Stop inactivity detection
    this.stopInactivityDetection();

    // Get amount of ticks, then stop the timer
    const { ticks } = this.ticker;
    this.ticker.stop(true);

    log.debug(`Executing tracker stop request (push = ${pushInterval}, dispatch = ${emitEvent})`);

    // Capturing & pushing interval, if it is longer than one second
    if (pushInterval && (ticks >= 1))
      await this.captureCurrentInterval(ticks);

    // Move current task to previous, reset active flag
    this.setTrackerStatus(false);
    this.trackingSessionId += 1;
    this.previousTask = this.currentTask;
    this.currentTask = null;

    // Reset current interval states
    this.currentInterval.startedAt = null;
    this.currentInterval.everPaused = false;

    // Stop event counter
    eventCounter.stop();

    // Stop heartbeat
    heartbeatMonitor.stop();

    // Ensure that activity proof timeout is suspended
    if (this.activityProofTimeoutTimerId) {

      clearTimeout(this.activityProofTimeoutTimerId);
      this.activityProofTimeoutTimerId = null;

    }

    // Release the persistent Wayland ScreenCast session so the recording
    // indicator disappears when tracking stops.
    Screenshot.stopWaylandDaemon();

    // Emit transactional event
    if (emitEvent)
      this.emit('stopped');

    return true;

  }

  /**
   * Captures current time interval, then submits it to the backend
   * @async
   * @param {Number} [ticksOverride] Amount of ticks tracked during this time interval
   */
  async captureCurrentInterval(ticksOverride, startAtRaw, endAtRaw) {

    // Fail if timer is stopped, or current task cannot be obtained
    if (!this.active || !this.currentTask)
      throw new UIError(500, 'Rejected interval capture due to stopped tracker');

    // Snapshot the task and session now, before any await, so a concurrent stop()
    // followed by a new task start cannot swap in a different one while this
    // capture is in flight.
    const capturedTask = this.currentTask;
    const capturedSessionId = this.trackingSessionId;

    try {

      // Get properties of current user account
      const currentUser = await Authentication.getCurrentUser();
      const currentTaskId = capturedTask.id;
      const currentTrackingFeatures = await trackingFeature.getCurrentFeatures() || [];

      // Get amount of ticks tracked
      const ticks = (typeof ticksOverride === 'number') ? ticksOverride : this.ticker.ticks;

      // Saving timestamp of this period end (NOW moment)
      let startAt = startAtRaw || this.currentInterval.startedAt;
      let endAt = endAtRaw || new Date();

      // Calculate start date using few conditions
      if (

        // If current tick start date is not set (race condition or some other scrapy reason)
        (!startAt || typeof startAt !== 'object' || typeof startAt.getTime !== 'function')

        // If delta between interval start & stop too large
        || (endAt.getTime() - startAt.getTime() > ((ticks + 2) * 1000))

        // Pause detected during this interval
        || this.currentInterval.everPaused

      ) {

        // In case if we can't be sure that currentInterval.startAt value is correct
        // we calculate it by subtraction ticks from Date.now()
        startAt = new Date(endAt.getTime() - (ticks * 1000));

      }

      // Check interval duration
      if (ticks === 0 || (endAt - startAt) < 1000) {

        log.warning('Ignore capture for interval less than 1 second');
        return false;

      }

      // Convert start and stop dates into ISO formatted strings
      startAt = startAt.toISOString();
      endAt = endAt.toISOString();
      log.debug(`Capturing interval: ${startAt} ~ ${endAt} (duration = ${ticks})`);


      // Getting activity metrics, then resetting the counter
      const systemActivity = eventCounter.systemPercentage;
      const keyboardActivity = eventCounter.keyboardPercentage || null;
      const mouseActivity = eventCounter.mousePercentage || null;
      eventCounter.reset();

      // Creating interval object
      const interval = {

        task_id: capturedTask.externalId,
        start_at: startAt,
        end_at: endAt,
        user_id: currentUser.id,
        activity_fill: systemActivity,
        keyboard_fill: keyboardActivity,
        mouse_fill: mouseActivity,

      };

      // Saving time interval
      await TimeController.saveTrackedTime(capturedTask.id, ticks);
      log.debug(`Track time is updated (+${ticks} ticks)`);

      // Creating screenshot, if screenshot capture enabled for this user account
      let intervalScreenshot = null;
      const mustCapture = capturedTask?.Project?.screenshotsState === ScreenshotsState.REQUIRED
      const optionalCapture = capturedTask?.Project?.screenshotsState === ScreenshotsState.OPTIONAL
      const screenshotAllowed = mustCapture
        || (optionalCapture && currentTrackingFeatures.includes('DESKTOP_SCREENSHOTS'))
        || (capturedTask?.Project == null && currentTrackingFeatures.includes('DESKTOP_SCREENSHOTS'));

      // The session may have ended during the awaits above. Never take a screenshot
      // then (it would also restart the Wayland daemon), but still push the interval.
      if (screenshotAllowed && capturedSessionId !== this.trackingSessionId) {

        log.debug('Skipping screenshot, since its tracking session has ended');

      } else if (screenshotAllowed) {

        try {

          // Capture screenshot in the soft-fail manner
          intervalScreenshot = await Screenshot.makeScreenshot();
          log.debug('Screenshot captured');

        } catch (err) {

          // Cancelled by stopping the tracker, which is not a failure
          if (err.errorId === 'WSCR017')
            log.debug('Screenshot cancelled, since tracking has stopped');
          else {

            log.error('Error occured during screenshot capture for interval', err, true);
            this.emit('screenshot-capture-failed', err);

          }

        }

      }

      // Pushing interval
      try {

        const pushedInterval = await IntervalsController.pushTimeInterval(interval, intervalScreenshot);

        // Push interval in Recent Queue if it is already backed up
        if (typeof pushedInterval === 'object' && !pushedInterval._isBackedUp)
          await IntervalsController.pushSyncedIntervalInQueue(
            interval,
            intervalScreenshot,
            pushedInterval.response.data.id
          );

        // Notifies user
        this.emit('interval-pushed', {
          screenshot: intervalScreenshot,
          interval: {
            task: {
              id: currentTaskId,
            },
            remote: pushedInterval,
            duration: ticks,
          },
        });

      } catch (error) {

        // Check is this server connectivity error
        if (error.request) {

          // Trigger offline mode
          OfflineMode.trigger();

          // Backup data to local DB
          await IntervalsController.backupInterval(interval, intervalScreenshot);

        } else {

          // Bypass non-connectivity errors
          throw error;

        }

        return false;

      }

      return true;

    } catch (error) {

      // Transparently pass all UIErrors
      if (error instanceof UIError)
        throw error;

      // Handle errors
      log.error('Error occured during the interval submit', error);
      throw new UIError(500, `Unhandled system error occured: ${error}`, 'EAUTH502', error);

    }

  }

}

module.exports = new TaskTracker();
