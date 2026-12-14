/**
 * Snowflake-style distributed IDs
 * 41 bits timestamp | 5 bits datacenter | 5 bits worker | 12 bits sequence
 */
export class SnowflakeIdGenerator {
  constructor({ datacenterId = 1, workerId = 1, epoch = 1_704_067_200_000 } = {}) {
    if (datacenterId < 0 || datacenterId > 31) throw new Error('datacenterId must be 0-31');
    if (workerId < 0 || workerId > 31) throw new Error('workerId must be 0-31');
    this.datacenterId = datacenterId;
    this.workerId = workerId;
    this.epoch = epoch;
    this.sequence = 0;
    this.lastTimestamp = -1n;
  }

  nextId() {
    let ts = BigInt(Date.now());
    if (ts < this.lastTimestamp) {
      // Clock moved backwards — wait
      const wait = Number(this.lastTimestamp - ts);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      ts = BigInt(Date.now());
    }

    if (ts === this.lastTimestamp) {
      this.sequence = (this.sequence + 1) & 0xfff;
      if (this.sequence === 0) {
        while (ts <= this.lastTimestamp) ts = BigInt(Date.now());
      }
    } else {
      this.sequence = 0;
    }

    this.lastTimestamp = ts;
    const id =
      ((ts - BigInt(this.epoch)) << 22n) |
      (BigInt(this.datacenterId) << 17n) |
      (BigInt(this.workerId) << 12n) |
      BigInt(this.sequence);

    return id.toString();
  }
}

let singleton;
export function getSnowflake(env) {
  if (!singleton) {
    singleton = new SnowflakeIdGenerator({
      datacenterId: env?.datacenterId ?? 1,
      workerId: env?.serverNodeId ?? 1,
    });
  }
  return singleton;
}
