import mongoose from 'mongoose';

/** One account's chat keys, sealed on the phone with its chat PIN plus `share`. */
const fields = {
  userId: { type: String, required: true, index: true },
  /** Identity public key of the sealed keys, so a phone can tell if it already has them. */
  publicKey: { type: String, required: true },
  salt: { type: String, required: true },
  rounds: { type: Number, required: true },
  blob: { type: String, required: true },
  /** Second half of the sealing key, encrypted with KEY_VAULT_SECRET. */
  share: { type: String, required: true },
  proofHash: { type: String, required: true },
  ownerHash: { type: String, required: true },
  /** Which KEY_VAULT_SECRET sealed this row. */
  secretId: { type: String, required: true },
  fails: { type: Number, default: 0 },
  lockedUntil: { type: Date, default: null },
};

const vaultSchema = new mongoose.Schema({ _id: String, ...fields }, { timestamps: true });

/** Vaults replaced after "forgot PIN". Kept, never deleted, so a mistake can be undone. */
const archiveSchema = new mongoose.Schema(fields, { timestamps: true });

/** Every key a chat has used, encrypted with a key only the owner's phone has. */
const ringSchema = new mongoose.Schema(
  {
    _id: String,
    userId: { type: String, required: true, index: true },
    chatId: { type: String, required: true },
    blob: { type: String, required: true },
  },
  { timestamps: true },
);

/** The account's chat keys, encrypted with KEY_VAULT_SECRET. Given back after login, no PIN. */
const keysSchema = new mongoose.Schema(
  { _id: String, publicKey: { type: String, required: true }, sealed: { type: String, required: true } },
  { timestamps: true },
);

export const ChatKeys = mongoose.model('ChatKeys', keysSchema);
export const ChatVault = mongoose.model('ChatVault', vaultSchema);
export const ChatVaultArchive = mongoose.model('ChatVaultArchive', archiveSchema);
export const ChatKeyRing = mongoose.model('ChatKeyRing', ringSchema);
