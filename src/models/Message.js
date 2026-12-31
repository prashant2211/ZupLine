import mongoose from 'mongoose';

const messageSchema = new mongoose.Schema(
  {
    _id: { type: String },
    chatId: { type: String, required: true, index: true },
    senderId: { type: String, required: true, index: true },
    // Client E2E ciphertext — server cannot read plaintext
    ciphertext: { type: String, required: true },
    contentType: {
      type: String,
      enum: ['text', 'image', 'video', 'audio', 'voice', 'document', 'sticker', 'system', 'location', 'contact', 'poll'],
      default: 'text',
    },
    mediaKey: String, // S3 object key (encrypted blob)
    mediaMeta: {
      durationMs: Number,
      width: Number,
      height: Number,
      mime: String,
      size: Number,
      waveform: [Number],
      opusBitrate: Number,
      sampleRate: Number,
    },
    idempotencyKey: { type: String, required: true },
    clientMsgId: String,
    lamport: Number,
    vectorClock: { type: Map, of: Number },
    replyToId: String,
    status: {
      type: String,
      enum: ['sent', 'delivered', 'read'],
      default: 'sent',
    },
    deliveredAt: Date,
    readAt: Date,
    receipts: [
      {
        userId: String,
        deliveredAt: Date,
        readAt: Date,
      },
    ],
    deletedFor: [String],
    deletedForEveryone: { type: Boolean, default: false },
    forwarded: { type: Boolean, default: false },
    viewOnce: { type: Boolean, default: false },
    viewOnceOpenedAt: Date,
    /** Buttons and parts of a business message, encrypted with the chat key like the text. */
    extra: String,
    reactions: [{ _id: false, userId: String, emoji: String }],
    /** Votes of a poll. What someone chose is encrypted with the chat key. */
    votes: { type: [{ _id: false, userId: String, data: String }], default: undefined },
    pollClosed: Boolean,
    starredBy: [String],
    partition: Number,
  },
  { timestamps: true, _id: false },
);

messageSchema.index({ chatId: 1, createdAt: -1 });
messageSchema.index({ idempotencyKey: 1 }, { unique: true });
messageSchema.index({ senderId: 1, createdAt: -1 });

export const Message = mongoose.model('Message', messageSchema);
