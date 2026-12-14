/**
 * Lamport & Vector clocks for causal ordering of chat events.
 */
export class LamportClock {
  constructor(nodeId) {
    this.nodeId = String(nodeId);
    this.time = 0;
  }

  tick() {
    this.time += 1;
    return { nodeId: this.nodeId, time: this.time };
  }

  update(remoteTime) {
    this.time = Math.max(this.time, Number(remoteTime) || 0) + 1;
    return { nodeId: this.nodeId, time: this.time };
  }
}

export class VectorClock {
  constructor(nodeId) {
    this.nodeId = String(nodeId);
    this.clock = { [this.nodeId]: 0 };
  }

  tick() {
    this.clock[this.nodeId] = (this.clock[this.nodeId] || 0) + 1;
    return { ...this.clock };
  }

  merge(remote) {
    if (!remote || typeof remote !== 'object') return this.tick();
    for (const [k, v] of Object.entries(remote)) {
      this.clock[k] = Math.max(this.clock[k] || 0, Number(v) || 0);
    }
    return this.tick();
  }

  /**
   * Returns -1 if a < b (happens-before), 1 if a > b, 0 if concurrent/equal.
   */
  static compare(a, b) {
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    let less = false;
    let greater = false;
    for (const k of keys) {
      const av = (a && a[k]) || 0;
      const bv = (b && b[k]) || 0;
      if (av < bv) less = true;
      if (av > bv) greater = true;
    }
    if (less && !greater) return -1;
    if (greater && !less) return 1;
    return 0;
  }
}
