import { Router } from 'express';
import { Status } from '../models/Status.js';
import { User } from '../models/User.js';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { getSnowflake } from '../services/ids/snowflake.js';
import { env } from '../config/env.js';
import { keyedPartition } from '../services/hashing/consistentHash.js';
import { emitToUsers } from '../services/realtime.js';
import { hidesPeer } from '../services/hidden.js';
import { PUBLIC_USER_FIELDS, publicUser } from '../services/userView.js';
import { fail } from '../services/errors.js';

const router = Router();
router.use(requireAuth);

function itemFor(s, me) {
  const keys = s.keys instanceof Map ? Object.fromEntries(s.keys) : s.keys || {};
  return {
    id: s._id,
    type: s.type,
    ciphertext: s.ciphertext,
    mediaKey: s.mediaKey,
    backgroundColor: s.backgroundColor,
    key: keys[me] || null,
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    viewCount: s.viewers?.length || 0,
    viewed: s.userId === me || s.viewers?.some((v) => v.userId === me) || false,
  };
}

/** Statuses shared with me (wrapped key present) plus my own. */
router.get('/', rateLimitMiddleware, async (req, res) => {
  const me = req.user._id;
  const now = new Date();
  const statuses = await Status.find({
    expiresAt: { $gt: now },
    $or: [{ userId: me }, { [`keys.${me}`]: { $exists: true } }],
  })
    .sort({ createdAt: 1 })
    .limit(500)
    .lean();

  const byUser = new Map();
  for (const s of statuses) {
    if (hidesPeer(me, s.userId)) continue;
    if (!byUser.has(s.userId)) byUser.set(s.userId, []);
    byUser.get(s.userId).push(itemFor(s, me));
  }
  const users = await User.find({ _id: { $in: [...byUser.keys()] } }).select(PUBLIC_USER_FIELDS).lean();
  const userMap = new Map(users.map((u) => [u._id, u]));

  const rings = [...byUser.entries()].map(([uid, items]) => ({
    user: publicUser(userMap.get(uid), req.user),
    items,
    isMine: uid === me,
    allViewed: items.every((i) => i.viewed),
    latestAt: items[items.length - 1]?.createdAt,
  }));
  rings.sort((a, b) => new Date(b.latestAt) - new Date(a.latestAt));
  return res.json({ rings });
});

router.post('/', rateLimitMiddleware, async (req, res) => {
  try {
    const { type = 'text', ciphertext, mediaKey, backgroundColor, keys = {} } = req.body || {};
    if (!ciphertext) return res.status(400).json({ error: 'ciphertext required' });
    const id = getSnowflake(env).nextId();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000);
    const clean = {};
    for (const [uid, blob] of Object.entries(keys || {})) {
      if (/^\w+$/.test(uid) && typeof blob === 'string' && blob.length < 400) clean[uid] = blob;
    }
    const doc = await Status.create({
      _id: id,
      userId: req.user._id,
      type,
      ciphertext,
      mediaKey,
      backgroundColor,
      keys: clean,
      expiresAt,
      viewers: [],
      partition: keyedPartition(req.user._id, 64),
    });
    emitToUsers(Object.keys(clean), { t: 'status.updated', userId: req.user._id });
    return res.status(201).json({ status: itemFor(doc.toObject(), req.user._id) });
  } catch (err) {
    return fail(res, err);
  }
});

router.post('/:id/view', rateLimitMiddleware, async (req, res) => {
  const me = req.user._id;
  const s = await Status.findOneAndUpdate(
    { _id: req.params.id, userId: { $ne: me }, 'viewers.userId': { $ne: me } },
    { $push: { viewers: { userId: me, viewedAt: new Date() } } },
    { new: true },
  ).lean();
  if (s) emitToUsers([s.userId], { t: 'status.viewed', statusId: s._id, viewCount: s.viewers.length });
  return res.json({ ok: true });
});

router.get('/:id/viewers', rateLimitMiddleware, async (req, res) => {
  const s = await Status.findOne({ _id: req.params.id, userId: req.user._id }).lean();
  if (!s) return res.status(404).json({ error: 'Not found' });
  const users = await User.find({ _id: { $in: s.viewers.map((v) => v.userId) } })
    .select(PUBLIC_USER_FIELDS)
    .lean();
  const map = new Map(users.map((u) => [u._id, u]));
  return res.json({
    viewers: s.viewers
      .slice()
      .reverse()
      .map((v) => ({ user: publicUser(map.get(v.userId), req.user), viewedAt: v.viewedAt }))
      .filter((v) => v.user && !hidesPeer(req.user._id, v.user.id)),
  });
});

router.delete('/:id', rateLimitMiddleware, async (req, res) => {
  await Status.deleteOne({ _id: req.params.id, userId: req.user._id });
  return res.json({ ok: true });
});

export default router;
