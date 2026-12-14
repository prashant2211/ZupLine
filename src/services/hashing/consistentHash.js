import crypto from 'crypto';

/**
 * Consistent hashing ring for shard / partition placement.
 * Minimizes remapping when nodes are added or removed.
 */
export class ConsistentHashRing {
  constructor(nodes = [], { replicas = 128 } = {}) {
    this.replicas = replicas;
    this.ring = new Map(); // hash -> node
    this.sorted = [];
    for (const n of nodes) this.addNode(n);
  }

  _hash(key) {
    return crypto.createHash('sha256').update(String(key)).digest().readUInt32BE(0);
  }

  addNode(node) {
    for (let i = 0; i < this.replicas; i++) {
      const h = this._hash(`${node}#${i}`);
      this.ring.set(h, node);
    }
    this.sorted = [...this.ring.keys()].sort((a, b) => a - b);
  }

  removeNode(node) {
    for (let i = 0; i < this.replicas; i++) {
      const h = this._hash(`${node}#${i}`);
      this.ring.delete(h);
    }
    this.sorted = [...this.ring.keys()].sort((a, b) => a - b);
  }

  getNode(key) {
    if (!this.sorted.length) return null;
    const h = this._hash(key);
    let lo = 0;
    let hi = this.sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.sorted[mid] < h) lo = mid + 1;
      else hi = mid;
    }
    const idx = this.sorted[lo] >= h ? lo : 0;
    return this.ring.get(this.sorted[idx]);
  }
}

/**
 * Keyed partition hashing — deterministic partition from conversation / user key.
 */
export function keyedPartition(key, partitionCount) {
  const h = crypto.createHash('sha256').update(String(key)).digest().readUInt32BE(0);
  return h % partitionCount;
}

/**
 * Power of Two Choices — pick the less-loaded of two random candidates.
 */
export function powerOfTwoChoices(candidates, loadFn) {
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  const i = Math.floor(Math.random() * candidates.length);
  let j = Math.floor(Math.random() * candidates.length);
  if (j === i) j = (j + 1) % candidates.length;
  const a = candidates[i];
  const b = candidates[j];
  return loadFn(a) <= loadFn(b) ? a : b;
}
