import { env } from '../../config/env.js';
import { Otp } from '../../models/Otp.js';
import { randomOtp, sha256 } from '../encryption/cryptoService.js';
import { sendFast2Sms } from './fast2sms.js';

/** Fixed code while the app is in development. Refused as soon as real SMS is on. */
const TEST_CODE = '2211';
const LIVE_DIGITS = 6;
const TTL_MS = 5 * 60_000;
const MAX_TRIES = 5;
const RESEND_MS = 30_000;
const MAX_PER_HOUR = 5;

export const isSmsLive = () => env.sms.live;

export class OtpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function needMode() {
  if (!env.sms.live && !env.otpDevMode) throw new OtpError(503, 'SMS codes are not set up on the server yet');
}

/** `purpose` keeps a login code from being used to reset a PIN, and the other way round. */
export async function requestOtp({ phone, countryCode, purpose = 'login' }) {
  needMode();
  const who = { phone: String(phone).replace(/\D/g, ''), countryCode: String(countryCode), purpose };
  const now = Date.now();
  const last = await Otp.findOne(who).lean();
  const sameHour = last?.windowAt && now - new Date(last.windowAt) < 3_600_000;
  if (env.sms.live && last) {
    if (now - new Date(last.createdAt) < RESEND_MS) throw new OtpError(429, 'Wait 30 seconds before asking for another code');
    if (sameHour && last.sends >= MAX_PER_HOUR) throw new OtpError(429, 'Too many codes. Try again in an hour');
  }
  const code = env.sms.live ? randomOtp(LIVE_DIGITS) : TEST_CODE;
  await Otp.deleteMany(who);
  await Otp.create({
    ...who,
    codeHash: sha256(code),
    expiresAt: new Date(now + TTL_MS),
    windowAt: sameHour ? last.windowAt : new Date(now),
    sends: sameHour ? (last.sends || 0) + 1 : 1,
  });
  if (env.sms.live) {
    try {
      await sendFast2Sms({ phone: who.phone, code });
    } catch (err) {
      console.error('[otp]', err.message);
      throw new OtpError(502, 'Could not send the SMS. Try again in a minute');
    }
  }
  return { expiresInSec: TTL_MS / 1000, digits: code.length };
}

export async function verifyOtp({ phone, countryCode, otp, purpose = 'login' }) {
  needMode();
  const who = { phone: String(phone).replace(/\D/g, ''), countryCode: String(countryCode), purpose };
  // Count the try before checking it, so parallel guesses cannot slip past the limit.
  const row = await Otp.findOneAndUpdate(
    { ...who, expiresAt: { $gt: new Date() }, attempts: { $lt: MAX_TRIES } },
    { $inc: { attempts: 1 } },
    { new: true },
  ).lean();
  if (!row) {
    const old = await Otp.findOne(who).lean();
    if (old && old.expiresAt > new Date()) throw new OtpError(429, 'Too many attempts. Ask for a new code');
    throw new OtpError(400, 'OTP expired');
  }
  if (row.codeHash !== sha256(String(otp))) throw new OtpError(400, 'Invalid OTP');
  const used = await Otp.updateOne({ _id: row._id, expiresAt: { $gt: new Date() } }, { $set: { expiresAt: new Date(0) } });
  if (!used.modifiedCount) throw new OtpError(400, 'OTP expired');
}
