import { Router } from 'express';
import { Call } from '../models/Call.js';
import { User } from '../models/User.js';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { PUBLIC_USER_FIELDS, publicUser } from '../services/userView.js';

const router = Router();
router.use(requireAuth);

router.get('/', rateLimitMiddleware, async (req, res) => {
  const me = req.user._id;
  const calls = await Call.find({ $or: [{ callerId: me }, { calleeId: me }] })
    .sort({ startedAt: -1 })
    .limit(150)
    .lean();
  const peerIds = calls.map((c) => (c.callerId === me ? c.calleeId : c.callerId));
  const users = await User.find({ _id: { $in: [...new Set(peerIds)] } }).select(PUBLIC_USER_FIELDS).lean();
  const map = new Map(users.map((u) => [u._id, u]));
  return res.json({
    calls: calls.map((c) => {
      const outgoing = c.callerId === me;
      const peerId = outgoing ? c.calleeId : c.callerId;
      return {
        id: c._id,
        media: c.media,
        status: c.status,
        outgoing,
        missed: !outgoing && ['missed', 'ringing'].includes(c.status),
        startedAt: c.startedAt,
        answeredAt: c.answeredAt,
        endedAt: c.endedAt,
        durationSec:
          c.answeredAt && c.endedAt ? Math.max(0, Math.round((c.endedAt - c.answeredAt) / 1000)) : 0,
        peer: publicUser(map.get(peerId), req.user) || { id: peerId },
      };
    }),
  });
});

export default router;
