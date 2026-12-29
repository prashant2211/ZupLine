import mongoose from 'mongoose';

/** One person hidden by one account. `_id` is `userId:chatId`. */
const hiddenSchema = new mongoose.Schema(
  {
    _id: String,
    userId: { type: String, required: true, index: true },
    chatId: { type: String, required: true },
    peerId: { type: String, required: true },
    /** Keyed hash of the PIN. Useless without KEY_VAULT_SECRET. */
    pinTag: { type: String, required: true },
  },
  { timestamps: true },
);

/** Wrong PIN tries of one account. */
const guardSchema = new mongoose.Schema({
  _id: String,
  fails: { type: Number, default: 0 },
  lastTryAt: Date,
  lockedUntil: { type: Date, default: null },
});

export const HiddenChat = mongoose.model('HiddenChat', hiddenSchema);
export const HiddenGuard = mongoose.model('HiddenGuard', guardSchema);
