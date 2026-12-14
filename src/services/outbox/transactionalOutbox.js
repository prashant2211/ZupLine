import { EventEmitter } from 'events';

/**
 * Transactional Outbox + Saga pattern.
 * Domain writes enqueue outbox events; a poller publishes reliably.
 */
export class TransactionalOutbox extends EventEmitter {
  constructor({ OutboxModel, pollMs = 500, batchSize = 50 } = {}) {
    super();
    this.OutboxModel = OutboxModel;
    this.pollMs = pollMs;
    this.batchSize = batchSize;
    this.running = false;
  }

  async enqueue(session, { aggregateType, aggregateId, type, payload, sagaId }) {
    const doc = {
      aggregateType,
      aggregateId,
      type,
      payload,
      sagaId: sagaId || null,
      status: 'pending',
      attempts: 0,
      createdAt: new Date(),
    };
    if (session) {
      await this.OutboxModel.create([doc], { session });
    } else {
      await this.OutboxModel.create(doc);
    }
  }

  start(publisher) {
    if (this.running) return;
    this.running = true;
    this._publisher = publisher;
    this._loop();
  }

  stop() {
    this.running = false;
    if (this._timer) clearTimeout(this._timer);
  }

  async _loop() {
    if (!this.running) return;
    try {
      const events = await this.OutboxModel.find({ status: 'pending' })
        .sort({ createdAt: 1 })
        .limit(this.batchSize)
        .lean();

      for (const ev of events) {
        try {
          await this._publisher(ev);
          await this.OutboxModel.updateOne(
            { _id: ev._id },
            { $set: { status: 'published', publishedAt: new Date() } },
          );
          if (ev.sagaId) this.emit('saga:step', ev);
        } catch (err) {
          await this.OutboxModel.updateOne(
            { _id: ev._id },
            {
              $inc: { attempts: 1 },
              $set: {
                lastError: String(err.message || err),
                status: (ev.attempts || 0) + 1 >= 10 ? 'failed' : 'pending',
              },
            },
          );
        }
      }
    } catch (err) {
      console.error('[outbox] poll failed:', err.message || err);
    }
    this._timer = setTimeout(() => this._loop(), this.pollMs);
  }
}

/**
 * Simple saga coordinator for multi-step flows (e.g. media upload → notify).
 */
export class SagaCoordinator {
  constructor() {
    this.sagas = new Map();
  }

  start(sagaId, steps) {
    this.sagas.set(sagaId, { steps, index: 0, status: 'running', compensations: [] });
  }

  async advance(sagaId, handler, compensate) {
    const saga = this.sagas.get(sagaId);
    if (!saga || saga.status !== 'running') return null;
    try {
      const step = saga.steps[saga.index];
      await handler(step);
      if (compensate) saga.compensations.push(compensate);
      saga.index += 1;
      if (saga.index >= saga.steps.length) {
        saga.status = 'completed';
      }
      return saga;
    } catch (err) {
      saga.status = 'compensating';
      for (const c of [...saga.compensations].reverse()) {
        try {
          await c();
        } catch {
          /* best effort */
        }
      }
      saga.status = 'failed';
      throw err;
    }
  }
}
