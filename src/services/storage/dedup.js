/**
 * Idempotency keys + deduplication window.
 * Prevents duplicate message delivery / double-posts under retries.
 */
export class DeduplicationWindow {
  constructor({ windowMs = 120_000, maxEntries = 100_000 } = {}) {
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.map = new Map(); // key -> { result, expiresAt }
  }

  _purge(now = Date.now()) {
    if (this.map.size < this.maxEntries * 0.9) {
      // opportunistic purge
      if (Math.random() > 0.02) return;
    }
    for (const [k, v] of this.map) {
      if (v.expiresAt <= now) this.map.delete(k);
    }
    if (this.map.size > this.maxEntries) {
      const overflow = this.map.size - this.maxEntries;
      let i = 0;
      for (const k of this.map.keys()) {
        this.map.delete(k);
        if (++i >= overflow) break;
      }
    }
  }

  /** Returns cached result if duplicate within window, else null. */
  get(key) {
    this._purge();
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return null;
    }
    return entry.result;
  }

  set(key, result) {
    this.map.set(key, { result, expiresAt: Date.now() + this.windowMs });
  }

  remember(key, compute) {
    const existing = this.get(key);
    if (existing !== null) return { duplicate: true, result: existing };
    const result = typeof compute === 'function' ? compute() : compute;
    this.set(key, result);
    return { duplicate: false, result };
  }
}
