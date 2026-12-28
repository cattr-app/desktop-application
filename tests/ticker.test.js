const test = require('node:test');
const assert = require('node:assert');
const { Ticker } = require('../app/src/utils/ticker');

test('delayed timer callback counts elapsed seconds once, not twice', () => {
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
    assert.equal(ticker.ticks, 1);

    // A three-second gap includes this tick, so total grows by 3 (to 4), not by 4 (to 5).
    now += 3000;
    callback();
    assert.equal(ticker.ticks, 4);
    ticker.stop();
  } finally {
    Date.now = realNow;
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
  }
});
