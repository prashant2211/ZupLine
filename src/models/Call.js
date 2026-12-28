import mongoose from 'mongoose';

const callSchema = new mongoose.Schema(
  {
    _id: { type: String },
    callerId: { type: String, required: true, index: true },
    calleeId: { type: String, required: true, index: true },
    chatId: { type: String, index: true },
    scope: { type: String, enum: ['direct', 'group'], default: 'direct' },
    participantIds: { type: [String], default: [] },
    groupTitle: { type: String, default: '' },
    media: { type: String, enum: ['audio', 'video'], default: 'audio' },
    status: {
      type: String,
      enum: ['ringing', 'answered', 'missed', 'declined', 'ended', 'busy'],
      default: 'ringing',
    },
    offer: { type: mongoose.Schema.Types.Mixed, default: null },
    invitePayload: { type: mongoose.Schema.Types.Mixed, default: null },
    iceCandidates: { type: [mongoose.Schema.Types.Mixed], default: [] },
    startedAt: { type: Date, default: Date.now },
    answeredAt: Date,
    endedAt: Date,
  },
  { timestamps: true, _id: false },
);

callSchema.index({ callerId: 1, startedAt: -1 });
callSchema.index({ calleeId: 1, startedAt: -1 });
callSchema.index({ participantIds: 1, startedAt: -1 });

export const Call = mongoose.model('Call', callSchema);
