import mongoose from 'mongoose';

/** Encrypted 4-digit codes. No chat or message ids. */
const codeSchema = new mongoose.Schema(
  {
    _id: { type: String },
    ownerId: { type: String, required: true, index: true },
    salt: { type: String, required: true },
    wrappedMaskKey: { type: String, required: true },
    pinCipher: { type: String, required: true },
  },
  { timestamps: true, _id: false },
);

/** Opaque PIN-wrapped payloads. No code ids and no chat ids. */
const blobSchema = new mongoose.Schema(
  {
    _id: { type: String },
    ownerId: { type: String, required: true, index: true },
    payload: { type: String, required: true },
  },
  { timestamps: true, _id: false },
);

/** Client-encrypted map of which code/blob belongs to which chat or message. */
const indexSchema = new mongoose.Schema(
  {
    _id: { type: String },
    ownerId: { type: String, required: true, unique: true, index: true },
    blob: { type: String, required: true },
  },
  { timestamps: true, _id: false },
);

export const MaskCode = mongoose.model('MaskCode', codeSchema);
export const MaskBlob = mongoose.model('MaskBlob', blobSchema);
export const MaskIndex = mongoose.model('MaskIndex', indexSchema);
