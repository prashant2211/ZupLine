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
