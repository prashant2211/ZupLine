/**
 * Backpressure + BBR-inspired send pacing for WebSocket fan-out.
 * Tracks inflight bytes / RTT-ish delay to avoid overwhelming slow clients.
 */
export class WsBackpressure {
  constructor({ highWater = 1_000_000, lowWater = 256_000 } = {}) {
    this.highWater = highWater;
    this.lowWater = lowWater;
    this.clients = new Map(); // ws -> state
  }

  track(ws) {
    this.clients.set(ws, {
      inflight: 0,
      paused: false,
      rttEwma: 50,
      bwEwma: 1_000_000, // bytes/sec estimate (BBR-like)
      lastAck: Date.now(),
    });
  }

  untrack(ws) {
    this.clients.delete(ws);
  }

  onSend(ws, bytes) {
    const s = this.clients.get(ws);
    if (!s) return true;
    s.inflight += bytes;
    if (s.inflight >= this.highWater) {
      s.paused = true;
      try {
        ws.pause?.();
      } catch {
        /* browser ws may not support pause */
      }
      return false;
    }
    return true;
  }

  onAck(ws, bytes, rttMs) {
    const s = this.clients.get(ws);
    if (!s) return;
    s.inflight = Math.max(0, s.inflight - bytes);
    if (rttMs != null) s.rttEwma = s.rttEwma * 0.8 + rttMs * 0.2;
    const now = Date.now();
    const dt = Math.max(1, now - s.lastAck) / 1000;
    s.bwEwma = s.bwEwma * 0.8 + (bytes / dt) * 0.2;
    s.lastAck = now;
    if (s.paused && s.inflight <= this.lowWater) {
      s.paused = false;
      try {
        ws.resume?.();
      } catch {
        /* */
      }
    }
  }

  /** Suggested max payload size based on BBR-like bandwidth * min RTT. */
  suggestedBatchBytes(ws) {
    const s = this.clients.get(ws);
    if (!s) return 16_384;
    const bdp = (s.bwEwma * s.rttEwma) / 1000;
    return Math.max(1024, Math.min(262_144, Math.floor(bdp / 2)));
  }

  isPaused(ws) {
    return this.clients.get(ws)?.paused === true;
  }
}
