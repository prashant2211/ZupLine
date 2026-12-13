import mongoose from 'mongoose';

/** Catalog of every S3 object so media is recorded in Mongo as well as the bucket. */
const mediaSchema = new mongoose.Schema(
  {
    _id: { type: String },
    key: { type: String, required: true, unique: true },
    folder: String,
    contentType: String,
    userId: { type: String, index: true },
    size: Number,
    chatId: { type: String, index: true },
    messageId: { type: String, index: true },
  },
  { timestamps: true, _id: false },
);

mediaSchema.index({ createdAt: -1 });

export const Media = mongoose.model('Media', mediaSchema);
