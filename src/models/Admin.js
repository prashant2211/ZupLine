import mongoose from 'mongoose';

const { Schema } = mongoose;

/** People who run ZupLine itself. Created only with `npm run create-admin` on the server. */
export const Admin = mongoose.model(
  'SuperAdmin',
  new Schema(
    {
      _id: String, // email, lower case
      name: String,
      passHash: { type: String, required: true },
      /** Going up by one signs out every open session. */
      round: { type: Number, default: 0 },
      totpSecret: String,
      totpOn: { type: Boolean, default: false },
      totpLast: { type: Number, default: 0 },
      fails: { type: Number, default: 0 },
      lockedUntil: Date,
      lastLoginAt: Date,
    },
    { timestamps: true },
  ),
);

export const AdminLog = mongoose.model(
  'SuperAdminLog',
  new Schema({ _id: String, by: String, what: String, target: String, detail: String, ip: String }, { timestamps: true }).index({ target: 1, _id: -1 }),
);

/** What users do, for the activity log: signing up, a new profile, joining a company. Never content. */
export const LOG_DAYS = 180;
export const ActivityLog = mongoose.model(
  'ActivityLog',
  new Schema(
    { _id: String, area: { type: String, enum: ['account', 'chat', 'social', 'work'] }, by: String, what: String, detail: String },
    { timestamps: { createdAt: true, updatedAt: false } },
  )
    .index({ area: 1, _id: -1 })
    .index({ by: 1, _id: -1 })
    .index({ createdAt: 1 }, { expireAfterSeconds: LOG_DAYS * 86_400 }),
);
