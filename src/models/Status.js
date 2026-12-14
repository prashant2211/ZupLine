import mongoose from 'mongoose';

const statusSchema = new mongoose.Schema(
  {
    _id: { type: String },
    userId: { type: String, required: true, index: true },
    type: { type: String, enum: ['text', 'image', 'video'], default: 'text' },
    ciphertext: { type: String, required: true },
    mediaKey: String,
    backgroundColor: String,
    // Per-viewer wrapped content key: userId -> AES blob (wrapped with owner⇄viewer ECDH key)
    keys: { type: Map, of: String, default: {} },
    expiresAt: { type: Date, required: true, index: true },
    viewers: [
      {
        userId: String,
        viewedAt: Date,
      },
    ],
    partition: Number,
  },
  { timestamps: true, _id: false },
);

statusSchema.index({ userId: 1, expiresAt: 1 });

export const Status = mongoose.model('Status', statusSchema);
