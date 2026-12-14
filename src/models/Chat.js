import mongoose from 'mongoose';

const participantSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    role: { type: String, enum: ['member', 'admin', 'owner'], default: 'member' },
    joinedAt: { type: Date, default: Date.now },
    // Sealed sender / per-chat encrypted session material (opaque to server)
    encryptedSessionBlob: String,
    // Who wrapped encryptedSessionBlob (their identity key + ours derive the wrap key)
    sessionWrappedBy: String,
    // Per-member chat list preferences
    pinnedAt: Date,
    mutedUntil: Date,
    archived: { type: Boolean, default: false },
    markedUnread: { type: Boolean, default: false },
    clearedAt: Date,
    hidden: { type: Boolean, default: false },
  },
  { _id: false },
);

const chatSchema = new mongoose.Schema(
  {
    _id: { type: String },
    type: { type: String, enum: ['direct', 'group', 'broadcast'], required: true },
    title: String,
    titleCipher: String,
    avatarKey: String,
    participants: [participantSchema],
    createdBy: String,
    partitionKey: { type: Number, index: true },
    shard: String,
    lastMessageAt: Date,
    lastMessagePreviewCipher: String,
    lastMessageId: String,
    lastMessageType: String,
    lastMessageSenderId: String,
    vectorClock: { type: Map, of: Number, default: {} },
    lamport: { type: Number, default: 0 },
  },
  { timestamps: true, _id: false },
);

chatSchema.index({ 'participants.userId': 1, lastMessageAt: -1 });
chatSchema.index({ type: 1, createdBy: 1 });

export const Chat = mongoose.model('Chat', chatSchema);
