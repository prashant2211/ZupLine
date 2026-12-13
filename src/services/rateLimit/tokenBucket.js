/**
 * Token Bucket + Sliding Window Log + AIMD congestion control.
 */

export class TokenBucket {
  constructor({ capacity = 100, refillPerSec = 20 } = {}) {
    this.capacity = capacity;
    this.tokens = capacity;
    this.refillPerSec = refillPerSec;
    this.lastRefill = Date.now();
  }

  _refill() {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
    this.lastRefill = now;
  }

  tryTake(cost = 1) {
    this._refill();
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return true;
    }
    return false;
  }
}

export class SlidingWindowLog {
  constructor({ windowMs = 60_000, maxEvents = 120 } = {}) {
    this.windowMs = windowMs;
    this.maxEvents = maxEvents;
    this.logs = new Map(); // key -> timestamps[]
  }

  allow(key) {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    let arr = this.logs.get(key) || [];
    arr = arr.filter((t) => t > cutoff);
    if (arr.length >= this.maxEvents) {
      this.logs.set(key, arr);
      return false;
    }
    arr.push(now);
    this.logs.set(key, arr);
    return true;
  }
}

/**
 * AIMD — Additive Increase / Multiplicative Decrease for send window sizing.
 * Used by WS gateway to adapt batch sizes under backpressure.
 */
export class AimdController {
  constructor({ min = 1, max = 64, initial = 8 } = {}) {
    this.min = min;
    this.max = max;
    this.window = initial;
  }

  onSuccess() {
    this.window = Math.min(this.max, this.window + 1);
    return this.window;
  }

  onCongestion() {
    this.window = Math.max(this.min, Math.floor(this.window / 2));
    return this.window;
  }
}

/** Per-key rate limiter combining token bucket + sliding window */
export class HybridRateLimiter {
  constructor(opts = {}) {
    this.buckets = new Map();
    this.sliding = new SlidingWindowLog(opts.sliding || {});
    this.bucketOpts = opts.bucket || {};
  }

  allow(key) {
    if (!this.sliding.allow(key)) return false;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new TokenBucket(this.bucketOpts);
      this.buckets.set(key, bucket);
    }
    return bucket.tryTake(1);
  }
}
