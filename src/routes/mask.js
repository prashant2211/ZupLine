import { Router } from 'express';
import { MaskBlob, MaskCode, MaskIndex } from '../models/Mask.js';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { getSnowflake } from '../services/ids/snowflake.js';
import { env } from '../config/env.js';

const router = Router();
router.use(requireAuth);

router.get('/index', rateLimitMiddleware, async (req, res) => {
  const doc = await MaskIndex.findOne({ ownerId: req.user._id }).lean();
  return res.json({ blob: doc?.blob || null });
});

router.put('/index', rateLimitMiddleware, async (req, res) => {
  const blob = String(req.body?.blob || '');
  if (!blob) return res.status(400).json({ error: 'blob required' });
  const ownerId = req.user._id;
  const existing = await MaskIndex.findOne({ ownerId }).lean();
  const id = existing?._id || getSnowflake(env).nextId();
  await MaskIndex.updateOne({ ownerId }, { $set: { _id: id, ownerId, blob } }, { upsert: true });
  return res.json({ ok: true });
});

router.post('/codes', rateLimitMiddleware, async (req, res) => {
  const { salt, wrappedMaskKey, pinCipher } = req.body || {};
  if (!salt || !wrappedMaskKey || !pinCipher) {
    return res.status(400).json({ error: 'salt, wrappedMaskKey and pinCipher required' });
  }
  const id = getSnowflake(env).nextId();
  await MaskCode.create({
    _id: id,
    ownerId: req.user._id,
    salt: String(salt),
    wrappedMaskKey: String(wrappedMaskKey),
    pinCipher: String(pinCipher),
  });
  return res.status(201).json({ id });
});

router.get('/codes/:id', rateLimitMiddleware, async (req, res) => {
  const doc = await MaskCode.findOne({ _id: req.params.id, ownerId: req.user._id }).lean();
  if (!doc) return res.status(404).json({ error: 'Not found' });
  return res.json({
    id: doc._id,
    salt: doc.salt,
    wrappedMaskKey: doc.wrappedMaskKey,
    pinCipher: doc.pinCipher,
  });
});

router.delete('/codes/:id', rateLimitMiddleware, async (req, res) => {
  await MaskCode.deleteOne({ _id: req.params.id, ownerId: req.user._id });
  return res.json({ ok: true });
});

router.post('/blobs', rateLimitMiddleware, async (req, res) => {
  const payload = String(req.body?.payload || '');
  if (!payload) return res.status(400).json({ error: 'payload required' });
  const id = getSnowflake(env).nextId();
  await MaskBlob.create({ _id: id, ownerId: req.user._id, payload });
  return res.status(201).json({ id });
});

router.get('/blobs/:id', rateLimitMiddleware, async (req, res) => {
  const doc = await MaskBlob.findOne({ _id: req.params.id, ownerId: req.user._id }).lean();
  if (!doc) return res.status(404).json({ error: 'Not found' });
  return res.json({ id: doc._id, payload: doc.payload });
});

router.delete('/blobs/:id', rateLimitMiddleware, async (req, res) => {
  await MaskBlob.deleteOne({ _id: req.params.id, ownerId: req.user._id });
  return res.json({ ok: true });
});

export default router;
