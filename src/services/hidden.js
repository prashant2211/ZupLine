import crypto from 'crypto';
import { env } from '../config/env.js';
import { HiddenChat, HiddenGuard } from '../models/HiddenChat.js';
import { keyFromSecret, sha256 } from './encryption/cryptoService.js';

/**
 * People an account has hidden. A hidden chat is never sent to any of that account's phones
 * unless the request carries a session opened with the right PIN.
 *
 * The list is held in memory because live events are filtered with it. That matches the
 * WebSocket gateway, which also needs the server to run as a single process.
 */
const SESSION_MS = 60 * 60_000;
const FREE_TRIES = 5;
const FIRST_LOCK_MS = 15 * 60_000;
const MAX_LOCK_MS = 24 * 3_600_000;

export const PRIVATE_CALL_NAME = 'ZupLine call';

/** A call from a hidden person rings without saying who it is. */
export const privateOffer = (callerId, offer) => ({
  ...(offer || {}),
  user: { id: String(callerId), displayName: PRIVATE_CALL_NAME },
  private: true,
});

const key = env.keyVaultSecret.length >= 32 ? keyFromSecret(env.keyVaultSecret, 'zupline-hidden-chats-v1') : null;
const byUser = new Map(); // userId -> Map<chatId, { peerId, pinTag }>
const sessions = new Map(); // sha256(token) -> { userId, pinTag, expiresAt }

export const isHiddenReady = () => Boolean(key);

export const pinTagFor = (userId, pin) =>
  crypto.createHmac('sha256', key).update(`${userId}:${pin}`).digest('hex');

function remember({ userId, chatId, peerId, pinTag }) {
  if (!byUser.has(userId)) byUser.set(userId, new Map());
  byUser.get(userId).set(chatId, { peerId, pinTag });
}

/** Must finish before the server takes requests, or hidden chats would show. */
export async function loadHidden() {
  for (const row of await HiddenChat.find().lean()) remember(row);
}

setInterval(() => {
  for (const [id, s] of sessions) if (s.expiresAt < Date.now()) sessions.delete(id);
}, 60_000).unref?.();

export const isHidden = (userId, chatId) => Boolean(byUser.get(String(userId))?.has(String(chatId)));

export const hiddenChatIds = (userId) => [...(byUser.get(String(userId))?.keys() || [])];

export const hiddenPeerIds = (userId) => [...(byUser.get(String(userId))?.values() || [])].map((h) => h.peerId);

export function hidesPeer(userId, peerId) {
  for (const h of byUser.get(String(userId))?.values() || []) if (h.peerId === String(peerId)) return true;
  return false;
}

export function sessionFor(token, userId) {
  if (!token) return null;
  const s = sessions.get(sha256(String(token)));
  if (!s || s.userId !== String(userId) || s.expiresAt < Date.now()) return null;
  s.expiresAt = Date.now() + SESSION_MS;
  return s;
}

const tokenOf = (req) => req.get('x-hidden-token') || '';

export const requestSession = (req) => sessionFor(tokenOf(req), req.user._id);

export function opens(session, chatId) {
  if (!session) return false;
  return byUser.get(session.userId)?.get(String(chatId))?.pinTag === session.pinTag;
}

export function openedChatIds(session) {
  if (!session) return [];
  return hiddenChatIds(session.userId).filter((id) => opens(session, id));
}

/** Hidden by the caller and not opened by this request. */
export function isLocked(req, chatId) {
  return isHidden(req.user._id, chatId) && !opens(requestSession(req), chatId);
}

/** Whether one socket of `userId` may get this live event. */
export function mayReceive(userId, token, event) {
  if (event?.t === 'chat.hidden') return true;
  const mine = byUser.get(String(userId));
  if (!mine?.size) return true;
  const chatId = event?.chatId || event?.payload?.chatId;
  if (chatId) return !mine.has(String(chatId)) || opens(sessionFor(token, userId), chatId);
  if (event?.t !== 'presence' && event?.t !== 'status.updated') return true;
  for (const [id, h] of mine) {
    if (h.peerId === String(event.userId)) return event.t === 'presence' && opens(sessionFor(token, userId), id);
  }
  return true;
}

export async function hideChat({ userId, chatId, peerId, pin }) {
  const row = { userId: String(userId), chatId: String(chatId), peerId: String(peerId), pinTag: pinTagFor(userId, pin) };
  await HiddenChat.create({ _id: `${row.userId}:${row.chatId}`, ...row });
  remember(row);
}

export async function unhideChat(userId, chatId) {
  await HiddenChat.deleteOne({ _id: `${userId}:${chatId}` });
  byUser.get(String(userId))?.delete(String(chatId));
}

/** Moves hidden chats to a new PIN: those opened by `session`, or all of them. */
export async function changePin(userId, pin, session = null) {
  const uid = String(userId);
  const pinTag = pinTagFor(uid, pin);
  const ids = session ? openedChatIds(session) : hiddenChatIds(uid);
  await HiddenChat.updateMany({ _id: { $in: ids.map((id) => `${uid}:${id}`) } }, { $set: { pinTag } });
  for (const id of ids) byUser.get(uid).get(id).pinTag = pinTag;
  for (const [k, s] of sessions) if (s.userId === uid && s !== session) sessions.delete(k);
  if (session) session.pinTag = pinTag;
}

export const clearGuard = (userId) => HiddenGuard.deleteOne({ _id: String(userId) });

/**
 * Counts the try before checking it, so parallel guesses cannot slip past the limit. The
 * answer is the same whether or not the account hides anyone.
 */
export async function openWithPin(userId, pin) {
  const _id = String(userId);
  const now = new Date();
  let guard;
  try {
    guard = await HiddenGuard.findOneAndUpdate(
      { _id, $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] },
      [
        {
          $set: {
            fails: {
              $cond: [
                { $lt: [{ $ifNull: ['$lastTryAt', now] }, new Date(now - MAX_LOCK_MS)] },
                1,
                { $add: [{ $ifNull: ['$fails', 0] }, 1] },
              ],
            },
            lastTryAt: now,
          },
        },
        {
          $set: {
            lockedUntil: {
              $cond: [
                { $gte: ['$fails', FREE_TRIES] },
                {
                  $add: [
                    now,
                    {
                      $min: [
                        MAX_LOCK_MS,
                        { $multiply: [FIRST_LOCK_MS, { $pow: [2, { $min: [10, { $subtract: ['$fails', FREE_TRIES] }] }] }] },
                      ],
                    },
                  ],
                },
                null,
              ],
            },
          },
        },
      ],
      { new: true, upsert: true },
    ).lean();
  } catch (err) {
    if (err?.code !== 11000) throw err; // Locked: the filter missed, so the upsert collided.
  }
  if (!guard) {
    const locked = await HiddenGuard.findById(_id).lean();
    const mins = Math.max(1, Math.ceil((new Date(locked?.lockedUntil || now) - now) / 60_000));
    return { waitMins: mins };
  }
  const pinTag = pinTagFor(_id, pin);
  const found = [...(byUser.get(_id)?.values() || [])].some((h) => h.pinTag === pinTag);
  if (!found) return { token: null };
  await clearGuard(_id);
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(sha256(token), { userId: _id, pinTag, expiresAt: Date.now() + SESSION_MS });
  return { token };
}

export const closeSession = (token) => sessions.delete(sha256(String(token || '')));
