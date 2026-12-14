import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';

/**
 * Append-only commit log with batching.
 * Messages are written sequentially then flushed in batches (WAL-style).
 */
export class AppendOnlyCommitLog extends EventEmitter {
  constructor({ dir, fileName = 'commit.log', batchSize = 50, flushMs = 25 } = {}) {
    super();
    this.dir = dir;
    this.filePath = path.join(dir, fileName);
    this.batchSize = batchSize;
    this.flushMs = flushMs;
    this.buffer = [];
    this.writing = false;
    fs.mkdirSync(dir, { recursive: true });
    this._timer = setInterval(() => this.flush(), flushMs);
    if (this._timer.unref) this._timer.unref();
  }

  append(record) {
    this.buffer.push({ ...record, _ts: Date.now() });
    if (this.buffer.length >= this.batchSize) this.flush();
  }

  async flush() {
    if (this.writing || !this.buffer.length) return;
    this.writing = true;
    const batch = this.buffer.splice(0, this.buffer.length);
    const lines = batch.map((r) => JSON.stringify(r)).join('\n') + '\n';
    try {
      await fs.promises.appendFile(this.filePath, lines, 'utf8');
      this.emit('flushed', batch.length);
    } catch (err) {
      this.buffer.unshift(...batch);
      this.emit('error', err);
    } finally {
      this.writing = false;
    }
  }

  async close() {
    clearInterval(this._timer);
    await this.flush();
  }
}

/**
 * Lightweight LSM-Tree style memtable + sorted SSTable flush simulation.
 * Hot writes go to memtable; periodic compaction merges into sorted runs.
 */
export class LsmMemTable {
  constructor({ maxEntries = 10_000, onFlush } = {}) {
    this.maxEntries = maxEntries;
    this.onFlush = onFlush;
    this.mem = new Map();
    this.sstables = [];
  }

  put(key, value) {
    this.mem.set(String(key), { value, ts: Date.now() });
    if (this.mem.size >= this.maxEntries) this.flush();
  }

  get(key) {
    const k = String(key);
    if (this.mem.has(k)) return this.mem.get(k).value;
    for (let i = this.sstables.length - 1; i >= 0; i--) {
      const found = this.sstables[i].get(k);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  flush() {
    if (!this.mem.size) return;
    const sorted = new Map([...this.mem.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
    this.sstables.push(sorted);
    if (this.onFlush) this.onFlush(sorted);
    this.mem.clear();
    if (this.sstables.length > 8) this.compact();
  }

  compact() {
    const merged = new Map();
    for (const table of this.sstables) {
      for (const [k, v] of table) merged.set(k, v);
    }
    this.sstables = [new Map([...merged.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)))];
  }
}
