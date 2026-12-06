/**
 * Real non-blocking timer scheduler backed by setTimeout.
 * Never blocks request handlers; cancels cleanly on replacement or shutdown.
 */
export class RealTimerScheduler {
  /**
   * @param {{ now: () => number }} clock
   */
  constructor(clock) {
    this.clock = clock;
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this._handles = new Map();
  }

  /**
   * @param {string} key
   * @param {number} atMs
   * @param {() => void} callback
   */
  set(key, atMs, callback) {
    this.cancel(key);
    const delayMs = Math.max(0, atMs - this.clock.now());
    const handle = setTimeout(() => {
      this._handles.delete(key);
      callback();
    }, delayMs);
    if (typeof handle.unref === 'function') {
      handle.unref();
    }
    this._handles.set(key, handle);
  }

  /**
   * @param {string} key
   */
  cancel(key) {
    const existing = this._handles.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      this._handles.delete(key);
    }
  }

  cancelAll() {
    for (const handle of this._handles.values()) {
      clearTimeout(handle);
    }
    this._handles.clear();
  }

  size() {
    return this._handles.size;
  }
}

/**
 * Deterministic in-memory timer scheduler for tests.
 * Fires scheduled callbacks in exact timestamp order as FakeClock advances.
 */
export class FakeTimerScheduler {
  /**
   * @param {import('./clock.js').FakeClock} fakeClock
   */
  constructor(fakeClock) {
    this.clock = fakeClock;
    /** @type {Map<string, { key: string, at: number, seq: number, callback: () => void }>} */
    this._timers = new Map();
    this._seq = 0;
  }

  /**
   * @param {string} key
   * @param {number} atMs
   * @param {() => void} callback
   */
  set(key, atMs, callback) {
    this._timers.set(key, {
      key,
      at: atMs,
      seq: ++this._seq,
      callback,
    });
  }

  /**
   * @param {string} key
   */
  cancel(key) {
    this._timers.delete(key);
  }

  cancelAll() {
    this._timers.clear();
  }

  size() {
    return this._timers.size;
  }

  /**
   * Advance fake time by `deltaMs`, firing due timers in chronological order.
   * Optional `afterEachFire` hook (e.g., draining actor queues) lets newly scheduled
   * follow-up timers within the window fire at their exact scheduled timestamps.
   *
   * @param {number} deltaMs
   * @param {() => Promise<void> | void} [afterEachFire]
   */
  async advanceBy(deltaMs, afterEachFire = null) {
    const target = this.clock.now() + deltaMs;
    while (true) {
      let next = null;
      for (const t of this._timers.values()) {
        if (t.at > target) continue;
        if (!next || t.at < next.at || (t.at === next.at && t.seq < next.seq)) {
          next = t;
        }
      }
      if (!next) break;
      this._timers.delete(next.key);
      if (next.at > this.clock.now()) {
        this.clock.setNow(next.at);
      }
      next.callback();
      if (afterEachFire) {
        await afterEachFire();
      }
    }
    if (target > this.clock.now()) {
      this.clock.setNow(target);
    }
  }
}
