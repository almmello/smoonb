const { setTimeout: wait } = require('node:timers/promises');

// The ceiling bounds open HTTP bodies and disk streams, never inventory size.
// Each lane owns one path through retries. A shared cooldown protects the host.
async function transferPool(items, transfer, {
  ceiling = Number(process.env.SMOONB_STORAGE_CONCURRENCY ?? 8),
  signal, progress = () => {}, clock = Date.now, sleep = wait,
} = {}) {
  if (!Number.isSafeInteger(ceiling) || ceiling < 1 || ceiling > 32) throw Object.assign(new RangeError('invalid_concurrency'), {code:'invalid_concurrency'});
  const iterator = items[Symbol.iterator]();
  const start = clock();
  let limit = Math.min(2, ceiling), successes = 0, cooldown = 0;
  let completed = 0, retries = 0, active = 0, peak = 0, bytes = 0, stopped;
  const snapshot = () => ({ completed, retries, active, peak, bytes, limit,
    elapsedMs:clock()-start, pausedMs:Math.max(0,cooldown-clock()) });
  const tick = setInterval(() => progress(snapshot()), 15000);
  tick.unref();
  async function ready() {
    while (!stopped && clock() < cooldown) await sleep(cooldown-clock(),undefined,{ signal });
    signal?.throwIfAborted();
    if (stopped) throw stopped;
  }
  function backoff({delay, status}) {
    if (delay>120000) {
      stopped = Object.assign(new Error('http_error'),{code:'http_error',status});
      return;
    }
    successes = 0;
    limit = Math.max(1, Math.floor(limit/2));
    if (status === 429 || status === 503 || delay>0) cooldown = Math.max(cooldown,clock()+delay);
  }
  const options = { signal, beforeAttempt:ready, onPressure:backoff,
    onRetry:()=>{ retries++; }, sleep:ms=>sleep(ms,undefined,{signal}) };
  // Launch only the lanes currently permitted. A decrease drains existing
  // streams. No per-object promises accumulate behind a slow transfer.
  const lanes = new Set();
  function pump() {
    while (!stopped && active < limit) {
      const next = iterator.next();
      if (next.done) break;
      peak = Math.max(peak,++active);
      const lane = run(next.value).catch(e=>{ stopped ??= e; }).finally(()=>{
        lanes.delete(lane);
        --active;
        pump();
      });
      lanes.add(lane);
    }
  }
  async function run(name) {
    await ready();
    const result = await transfer(name, options);
    completed++;
    if (result !== false) {
      bytes += result?.bytes || 0;
      if (clock() >= cooldown && ++successes >= 2*limit) {
        successes = 0;
        limit = Math.min(ceiling,limit+1);
      }
    }
  }
  try {
    pump();
    while (lanes.size) await Promise.all(lanes);
    if (stopped) throw stopped;
    progress(snapshot());
    return snapshot();
  } finally { clearInterval(tick); }
}
module.exports = {transferPool};
