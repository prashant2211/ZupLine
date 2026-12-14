import mongoose from 'mongoose';

const outboxSchema = new mongoose.Schema({
  aggregateType: String,
  aggregateId: String,
  type: String,
  payload: mongoose.Schema.Types.Mixed,
  sagaId: String,
  status: { type: String, enum: ['pending', 'published', 'failed'], default: 'pending', index: true },
  attempts: { type: Number, default: 0 },
  lastError: String,
  createdAt: { type: Date, default: Date.now, index: true },
  publishedAt: Date,
});

export const Outbox = mongoose.model('Outbox', outboxSchema);
