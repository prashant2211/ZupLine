import mongoose from 'mongoose';

const deviceSchema = new mongoose.Schema(
  {
    deviceId: String,
    platform: String,
    pushToken: String,
    publicKey: String, // E2E identity public key (base64)
    lastSeenAt: Date,
  },
  { _id: false },
);

const userSchema = new mongoose.Schema(
  {
    _id: { type: String }, // snowflake
    phone: { type: String, required: true, unique: true, index: true },
    countryCode: { type: String, required: true },
    displayName: { type: String, default: '' },
    about: { type: String, default: 'Hey there! I am using LetsTalk.' },
    avatarKey: String,
    // Encrypted profile fields (AES blobs)
    profileEnc: {
      avatarKey: String, // S3 key
      displayNameCipher: String,
      aboutCipher: String,
    },
    pinHash: String,
    pinSalt: String,
    biometricEnabled: { type: Boolean, default: false },
    identityPublicKey: String,
    identityPublicKeys: { type: [String], default: [] },
    signedPreKey: String,
    oneTimePreKeys: [String],
    devices: [deviceSchema],
    statusPrivacy: { type: String, enum: ['contacts', 'contacts_except', 'only_share'], default: 'contacts' },
    lastSeenPrivacy: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' },
    onlinePrivacy: { type: String, enum: ['same', 'nobody'], default: 'same' },
    contactIds: { type: [String], default: [] },
    lastSeenAt: Date,
    isOnline: { type: Boolean, default: false },
    /** Chat 1, Social 2, Work 4, added up. No default: missing means not worked out yet (services/admin/people.js). */
    uses: Number,
    /** Set for the numbers of businesses (services/platform/business.js). Nobody signs in as one. */
    business: { type: new mongoose.Schema({ verified: Boolean }, { _id: false }), default: undefined },
    tenantPartition: { type: Number, index: true }, // keyed partition for isolation
  },
  { timestamps: true, _id: false },
);

userSchema.index({ phone: 1, countryCode: 1 });

userSchema.index({ uses: 1, createdAt: -1, _id: -1 });
userSchema.index({ createdAt: -1, _id: -1 });

export const User = mongoose.model('User', userSchema);
