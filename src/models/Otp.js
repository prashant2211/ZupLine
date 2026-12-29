import mongoose from 'mongoose';

const otpSchema = new mongoose.Schema({
  phone: { type: String, required: true, index: true },
  countryCode: { type: String, required: true },
  purpose: { type: String, default: 'login' },
  codeHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  /** Codes sent in the hour that began at windowAt. */
  sends: { type: Number, default: 1 },
  windowAt: Date,
  expiresAt: { type: Date, required: true, index: true },
  createdAt: { type: Date, default: Date.now },
});

otpSchema.index({ phone: 1, countryCode: 1 });

export const Otp = mongoose.model('Otp', otpSchema);
