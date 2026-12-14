import { Router } from 'express';
import { User } from '../models/User.js';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { PUBLIC_USER_FIELDS, publicUser } from '../services/userView.js';

const router = Router();
router.use(requireAuth);

router.get('/search', rateLimitMiddleware, async (req, res) => {
  const q = String(req.query.q || '').replace(/\D/g, '');
  if (q.length < 4) return res.json({ users: [] });
  const users = await User.find({
    phone: { $regex: q },
    _id: { $ne: req.user._id },
  })
    .select(PUBLIC_USER_FIELDS)
    .limit(20)
    .lean();
  return res.json({ users: users.map((u) => publicUser(u, req.user)) });
});

/**
 * Address-book discovery: client sends normalized national numbers from the
 * device contacts; we return which of them have a LetsTalk account.
 */
router.post('/match', rateLimitMiddleware, async (req, res) => {
  const raw = Array.isArray(req.body?.phones) ? req.body.phones : [];
  const phones = [
    ...new Set(
      raw
        .map((p) => String(p).replace(/\D/g, ''))
        .filter((p) => p.length >= 8 && p.length <= 15),
    ),
  ].slice(0, 5000);
  if (!phones.length) return res.json({ users: [] });
  const users = await User.find({ phone: { $in: phones }, _id: { $ne: req.user._id } })
    .select(PUBLIC_USER_FIELDS)
    .lean();
  const ids = users.map((u) => u._id);
  if (ids.length) {
    await User.updateOne({ _id: req.user._id }, { $addToSet: { contactIds: { $each: ids } } });
  }
  return res.json({ users: users.map((u) => publicUser(u, req.user)) });
});

/** Batch profile lookup (group members, status owners, call peers). */
router.post('/batch', rateLimitMiddleware, async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(String).slice(0, 500);
  if (!ids.length) return res.json({ users: [] });
  const users = await User.find({ _id: { $in: ids } }).select(PUBLIC_USER_FIELDS).lean();
  return res.json({ users: users.map((u) => publicUser(u, req.user)) });
});

router.get('/:id', rateLimitMiddleware, async (req, res) => {
  const u = await User.findById(req.params.id).select(PUBLIC_USER_FIELDS).lean();
  if (!u) return res.status(404).json({ error: 'Not found' });
  return res.json({ user: publicUser(u, req.user) });
});

export default router;
