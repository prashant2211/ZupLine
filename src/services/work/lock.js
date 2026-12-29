import crypto from 'crypto';
import { env } from '../../config/env.js';
import { Lock, Session } from '../../models/Work.js';
import { keyFromSecret, sha256 } from '../encryption/cryptoService.js';

/**
 * The 4-digit Work PIN. It is checked only here, never on the phone, and wrong tries lock Work
 * for longer each time. Sessions are kept in the database, so several servers can share them.
 */
const SESSION_MS = 12 * 3_600_000;
const FREE_TRIES = 5;
const FIRST_LOCK_MS = 5 * 60_000;
const MAX_LOCK_MS = 24 * 3_600_000;
const FRESH_MS = 30_000;

const key = env.keyVaultSecret.length >= 32 ? keyFromSecret(env.keyVaultSecret, 'zupline-work-pin-v1') : null;
export const isWorkReady = () => Boolean(key);

const tagOf = (userId, pin) => crypto.createHmac('sha256', key).update(`${userId}:${pin}`).digest('hex');
const known = new Map(); // sha256(token) -> { userId, expiresAt, checkedAt }

setInterval(() => {
  for (const [id, s] of known) if (s.checkedAt < Date.now() - FRESH_MS) known.delete(id);
}, 60_000).unref();

export const hasPin = async (userId) => Boolean((await Lock.findById(String(userId)).select('pinTag').lean())?.pinTag);

export async function openSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await Session.create({ _id: sha256(token), userId: String(userId), expiresAt: new Date(Date.now() + SESSION_MS) });
  return token;
}

export async function isOpen(token, userId) {
  if (!token || typeof token !== 'string' || token.length > 100) return false;
  const id = sha256(token);
  let s = known.get(id);
  if (!s || s.checkedAt < Date.now() - FRESH_MS) {
    const row = await Session.findById(id).lean();
    if (!row) {
      known.delete(id);
      return false;
    }
    s = { userId: row.userId, expiresAt: +row.expiresAt, checkedAt: Date.now() };
    known.set(id, s);
    if (s.expiresAt - Date.now() < SESSION_MS / 2 && s.expiresAt > Date.now()) {
      s.expiresAt = Date.now() + SESSION_MS;
      await Session.updateOne({ _id: id }, { $set: { expiresAt: new Date(s.expiresAt) } });
    }
  }
  return s.userId === String(userId) && s.expiresAt > Date.now();
}

export async function closeSession(token) {
  const id = sha256(String(token || ''));
  known.delete(id);
  await Session.deleteOne({ _id: id });
}

/** Sets the PIN and signs Work out everywhere. */
export async function setPin(userId, pin) {
  const _id = String(userId);
  await Lock.updateOne({ _id }, { $set: { pinTag: tagOf(_id, pin), fails: 0, lockedUntil: null } }, { upsert: true });
  await Session.deleteMany({ userId: _id });
  for (const [id, s] of known) if (s.userId === _id) known.delete(id);
}

/** Counts the try before checking it, so guesses sent at the same time cannot pass the limit. */
export async function tryPin(userId, pin) {
  const _id = String(userId);
  const now = new Date();
  const row = await Lock.findOneAndUpdate(
    { _id, pinTag: { $type: 'string' }, $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] },
    { $inc: { fails: 1 }, $set: { lastTryAt: now } },
    { new: true },
  ).lean();
  if (!row) {
    const locked = await Lock.findById(_id).lean();
    if (!locked?.pinTag) return { missing: true };
    return { waitMins: Math.max(1, Math.ceil((new Date(locked.lockedUntil || now) - now) / 60_000)) };
  }
  const over = row.fails - FREE_TRIES;
  if (over >= 0) {
    const ms = Math.min(MAX_LOCK_MS, FIRST_LOCK_MS * 2 ** Math.min(over, 10));
    await Lock.updateOne({ _id }, { $set: { lockedUntil: new Date(+now + ms) } });
  }
  const right = crypto.timingSafeEqual(Buffer.from(row.pinTag, 'hex'), Buffer.from(tagOf(_id, pin), 'hex'));
  if (!right) return { ok: false, left: Math.max(0, FREE_TRIES - row.fails) };
  await Lock.updateOne({ _id }, { $set: { fails: 0, lockedUntil: null } });
  return { ok: true };
}
