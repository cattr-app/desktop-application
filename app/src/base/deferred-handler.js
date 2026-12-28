const IntervalsController = require('../controller/time-intervals');
const TimeIntervalModel = require('../models').db.models.Interval;
const Log = require('../utils/log');
const OfflineMode = require('./offline-mode');
const TaskTracker = require('./task-tracker');

const log = new Log('DeferredHandler');

/**
 * If deferred intervals push procedure is already running,
 * we should lock this from more executions to avoid collisions
 * @type {Boolean}
 */
let threadLock = false;

/**
 * Pushes deferred intervals
 * @return {Promise<Boolean|Error>} True, if everything is pushed, error otherwise
 */
const deferredIntervalsPush = async () => {

  // Check thread lock
  if (threadLock)
    return;

  // Locking thread
  threadLock = true;

  // Getting all deferred intervals
  const deferredIntervals = await TimeIntervalModel.findAll({ where: { synced: false } });

  // Skip sync routine if there are no deffered intervals
  if (deferredIntervals.length === 0) {

    threadLock = false;
    return;

  }

  // Iterating over deferred intervals — each is wrapped in its own try/catch so
  // a single bad interval does not abort the rest of the queue.
  // eslint-disable-next-line no-restricted-syntax
  for await (const rawInterval of deferredIntervals) {

    try {

      /* eslint camelcase: 0 */
      const preparedInterval = {

        _isDeferred: true,
        task_id: rawInterval.taskId,
        start_at: rawInterval.startAt,
        end_at: rawInterval.endAt,
        user_id: rawInterval.userId,
        activity_fill: rawInterval.systemActivity,

      };

      if (rawInterval.mouseActivity)
        preparedInterval.mouse_fill = rawInterval.mouseActivity;

      if (rawInterval.keyboardActivity)
        preparedInterval.keyboard_fill = rawInterval.keyboardActivity;

      // Use only the screenshot that was stored with this interval.
      // Taking a fresh screenshot here would bypass the user's screenshot policy and
      // capture post-tracking desktop activity, so we replay exactly what was saved
      // (which may intentionally be null when screenshots are disabled for the user).
      const screenshot = rawInterval.screenshot || null;

      const res = await IntervalsController.pushTimeInterval(preparedInterval, screenshot);

      log.debug(`Deferred interval (${res.response.data.id}) has been pushed`);

      rawInterval.synced = true;
      rawInterval.remoteId = res.response.data.id;

      // The push already succeeded — guard against a failed save causing the
      // row to stay unsynced and be re-uploaded on the next cycle.
      try {
        await rawInterval.save();
      } catch (saveErr) {
        log.warning(`Could not mark interval ${rawInterval.id} synced; deleting to prevent duplicate upload: ${saveErr}`);
        await rawInterval.destroy().catch(() => {});
      }

      TaskTracker.emit('interval-pushed', { deferred: true });

      await IntervalsController.reduceSyncedIntervalQueue();

    } catch (error) {

      // Network error — trigger offline mode and abort the rest of the queue.
      if (error.isNetworkError) {

        OfflineMode.trigger();
        threadLock = false;
        return;

      }

      // Server rejected this interval with 422. Skip it this cycle rather than
      // destroying it — the row stays in the queue for manual inspection/export.
      // Destroying on 422 alone risks permanent data loss if the rejection is
      // transient or caused by a server-side bug.
      if (error.isApiError && error.statusCode === 422) {

        log.warning(`Server rejected interval ${rawInterval.id} with 422 (${error.code}): ${error.message}. Row preserved for recovery.`);

      } else {

        // Transient or unknown error — leave in queue and retry next cycle.
        const status = error.statusCode || 'unknown';
        const code = error.code || '';
        const msg = error.message || String(error);
        log.warning(`Skipping deferred interval ${rawInterval.id}: HTTP ${status} ${code} — ${msg}`);

      }

    }

  }

  log.debug('Deferred screenshots queue is empty, nice work');

  // Unlocking thread
  threadLock = false;

};

// Push deferred intervals if connection is restored
OfflineMode.on('connection-restored', deferredIntervalsPush);
OfflineMode.once('connection-ok', deferredIntervalsPush);

// Also retry the queue every 60 seconds so intervals queued due to screenshot
// failures (not network failures) are eventually uploaded without user action.
setInterval(deferredIntervalsPush, 60 * 1000);
