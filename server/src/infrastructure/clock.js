export class SystemClock {
  now() {
    return Date.now();
  }
}

export class FakeClock {
  /**
   * @param {number} [initialNow]
   */
  constructor(initialNow = 1000) {
    this._now = initialNow;
  }

  now() {
    return this._now;
  }

  /**
   * @param {number} ms
   */
  setNow(ms) {
    if (ms < this._now) {
      throw new Error(`FakeClock cannot move backwards (${ms} < ${this._now})`);
    }
    this._now = ms;
  }

  /**
   * @param {number} deltaMs
   */
  advanceBy(deltaMs) {
    if (deltaMs < 0) {
      throw new Error(`FakeClock cannot advance by negative ms (${deltaMs})`);
    }
    this._now += deltaMs;
    return this._now;
  }
}
