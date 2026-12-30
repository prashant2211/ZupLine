import crypto from 'crypto';
import { LoginCode, WebSession } from '../../models/Platform.js';
import { User } from '../../models/User.js';
import { findPerson, writeAsZupLine } from './business.js';
import { hashOf, limiter, same, secretText } from './core.js';

/** Signing in to the developer site. The code arrives in the ZupLine app, from the ZupLine account. */
const COOKIE = 'zl_dev';
const DAYS = 14;
const byAddress = limiter(20 / 3600, 20);
const tries = limiter(60 / 3600, 30);
const HOUR = 3_600_000;

export class WebError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const cookieOf = (req) => new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{40,80})`).exec(req.headers.cookie || '')?.[1] || '';

export async function sendCode(req, phone, purpose = 'login') {
  const number = digits(phone);
  if (number.length < 8 || number.length > 17) throw new WebError(400, 'Enter your full number with the country code');
  if (!byAddress(req.ip)) throw new WebError(429, 'Too many codes were asked for. Try again later');
  const _id = hashOf(`${purpose}:${number}`);
  const old = await LoginCode.findById(_id).lean();
  const fresh = !old?.windowAt || Date.now() - old.windowAt > HOUR;
  if (!fresh && old.sends >= 5) throw new WebError(429, 'Too many codes for this number. Try again in an hour');
  if (old && Date.now() - old.updatedAt < 30_000) throw new WebError(429, 'Wait 30 seconds before you ask for a new code');
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await LoginCode.updateOne({ _id }, { $set: { hash: hashOf(`${_id}:${code}`), tries: 0, sends: fresh ? 1 : old.sends + 1, windowAt: fresh ? new Date() : old.windowAt, expiresAt: new Date(Date.now() + 300_000), purpose } }, { upsert: true });
  // The answer is the same, and as fast, whether or not this number uses ZupLine.
  void (async () => {
    const user = await findPerson(number);
    if (!user) return;
    if (process.env.LOCAL_DB) console.log(`[platform] code for ${number}: ${code}`);
    await writeAsZupLine(user, `${code} is your ZupLine for Developers code. It works for 5 minutes.\n\nDo not give it to anyone. If you did not ask for it, ignore this message.`);
  })().catch((err) => console.error('[platform] code not sent', err.message));
}

/** Checks a code once. Gives the person, or refuses. */
export async function checkCode(req, phone, code, purpose = 'login') {
  if (!tries(req.ip)) throw new WebError(429, 'Too many tries. Wait a while');
  const number = digits(phone);
  const _id = hashOf(`${purpose}:${number}`);
  // Counting the try first, in one step, so many at once cannot get more than five.
  const row = await LoginCode.findOneAndUpdate({ _id, tries: { $lt: 5 }, expiresAt: { $gt: new Date() } }, { $inc: { tries: 1 } }).lean();
  if (!row) throw new WebError(400, 'This code has ended. Ask for a new one');
  if (!same(row.hash, hashOf(`${_id}:${digits(code)}`))) throw new WebError(400, 'Wrong code');
  const used = await LoginCode.updateOne({ _id, hash: row.hash }, { $set: { hash: 'used', expiresAt: new Date(0) } });
  const user = used.modifiedCount && (await findPerson(number));
  if (!user) throw new WebError(400, 'This code has ended. Ask for a new one');
  return user;
}

export async function openWeb(req, res, userId) {
  const token = secretText(36);
  await WebSession.create({ _id: hashOf(token), userId: String(userId), expiresAt: new Date(Date.now() + DAYS * 86_400_000) });
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/', maxAge: DAYS * 86_400_000 });
}
export async function closeWeb(req, res) {
  const token = cookieOf(req);
  if (token) await WebSession.deleteOne({ _id: hashOf(token) });
  res.clearCookie(COOKIE, { path: '/' });
}

/** Fills req.user, or answers 401. A page on another site cannot use someone's session. */
export async function needWeb(req, res, next) {
  try {
    const from = req.get('origin');
    if (req.method !== 'GET' && from && new URL(from).host !== req.get('host') && !process.env.LOCAL_DB) throw new WebError(403, 'Refused');
    const token = cookieOf(req);
    const row = token && (await WebSession.findOne({ _id: hashOf(token), expiresAt: { $gt: new Date() } }).lean());
    req.user = row && (await User.findById(row.userId).lean());
    if (!req.user) throw new WebError(401, 'Sign in first');
    next();
  } catch (err) {
    webError(err, res);
  }
}
export function webError(err, res) {
  if (!err.status) console.error('[developers]', err.message);
  res.status(err.status || 500).json({ error: err.status ? err.details || err.message : 'Something went wrong. Try again' });
}
export const web = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (err) {
    webError(err, res);
  }
};
