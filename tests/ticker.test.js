const assert = require('assert');
const Module = require('module');
const EventEmitter = require('events');
const { Ticker } = require('../app/src/utils/ticker');

function testDelayedTickerCallback() {
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  const realNow = Date.now;
  let callback;
  let now = 1000000;
  global.setInterval = (fn) => { callback = fn; return 1; };
  global.clearInterval = () => {};
  Date.now = () => now;

  try {
    const ticker = new Ticker();
    ticker.start();
    now += 1000;
    callback();
    assert.strictEqual(ticker.ticks, 1);

    // A three-second gap includes this tick, so total grows by 3 (to 4), not by 4 (to 5).
    now += 3000;
    callback();
    assert.strictEqual(ticker.ticks, 4);
    ticker.stop();
  } finally {
    Date.now = realNow;
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
  }
}

function testCaptureThresholdAfterJump() {
  const realLoad = Module._load;
  const activeWindow = new EventEmitter();
  const powerMonitor = new EventEmitter();
  class FakeLog {
    debug() {}
    error() {}
    warn() {}
    info() {}
  }
  const stubs = {
    electron: { powerMonitor },
    '../utils/log': FakeLog,
    '../models': { db: { models: { Task: {}, Project: {} } } },
    '../utils/errors': { UIError: class extends Error {} },
    './offline-mode': { enabled: false },
    '../utils/screenshot': {},
    './authentication': {},
    '../controller/time': {},
    '../controller/tasks': {},
    '../utils/event-counter': { start() {}, stop() {} },
    '../utils/heartbeat-monitor': {},
    '../controller/time-intervals': {},
    '../controller/tracking-features': {},
    './active-window': activeWindow,
    '../constants/ScreenshotsState': {},
  };
  let loaded = false;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    if (request === '../utils/ticker') {
      loaded = true;
      return realLoad.apply(this, arguments);
    }
    return realLoad.apply(this, arguments);
  };
  let tracker;
  try {
    const trackerPath = require.resolve('../app/src/base/task-tracker');
    delete require.cache[trackerPath];
    tracker = require('../app/src/base/task-tracker');
  } finally {
    Module._load = realLoad;
  }
  assert.ok(loaded && tracker, 'TaskTracker should load with stubbed dependencies');
  tracker.captureInterval = 5;
  tracker.currentTaskTimeTrackedToday = 0;
  const captured = [];
  tracker.captureCurrentInterval = (ticks) => captured.push(ticks);

  tracker.ticker._ticks = 4;
  tracker.ticker.emit('tick');
  assert.deepStrictEqual(captured, []);

  // The timer jumped over the exact capture point from 4 to 6.
  tracker.ticker._ticks = 6;
  tracker.ticker.emit('tick');
  assert.deepStrictEqual(captured, [6]);
  assert.strictEqual(tracker.ticker.ticks, 0, 'the ticker resets after capturing');
}

testDelayedTickerCallback();
testCaptureThresholdAfterJump();
console.log('ticker and interval capture tests passed');
