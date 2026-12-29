import { Router } from 'express';
import { Call } from '../models/Call.js';
import { User } from '../models/User.js';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { PUBLIC_USER_FIELDS, publicUser } from '../services/userView.js';
import { hidesPeer, privateOffer } from '../services/hidden.js';
import { iceServers } from '../services/calls/ice.js';

const router = Router();
router.use(requireAuth);

router.get('/ice', rateLimitMiddleware, (req, res) => {
  return res.json({ iceServers: iceServers(String(req.user._id)) });
});

router.get('/:id/ring', rateLimitMiddleware, async (req, res) => {
  const me = String(req.user._id);
  const call = await Call.findById(req.params.id).lean();
  if (!call) return res.status(404).json({ error: 'Not found' });
  const occupants = [call.callerId, call.calleeId, ...(call.participantIds || [])].map(String);
  if (!occupants.includes(me)) return res.status(403).json({ error: 'Forbidden' });
  const secret = call.scope !== 'group' && hidesPeer(me, call.callerId);
  const caller = secret ? null : await User.findById(call.callerId).select(PUBLIC_USER_FIELDS).lean();
  return res.json({
    callId: call._id,
    media: call.media,
    status: call.status,
    group: call.scope === 'group',
    chatId: call.chatId || null,
    groupTitle: call.groupTitle || '',
    from: call.callerId,
    offer: secret ? privateOffer(call.callerId, call.offer) : call.offer || null,
    invite: call.invitePayload || null,
    ice: call.iceCandidates || [],
    caller: publicUser(caller, req.user) || { id: call.callerId },
  });
});

router.get('/', rateLimitMiddleware, async (req, res) => {
  const me = req.user._id;
  const all = await Call.find({
    $or: [{ callerId: me }, { calleeId: me }, { participantIds: me }],
  })
    .sort({ startedAt: -1 })
    .limit(150)
    .lean();
  const calls = all.filter((c) => c.scope === 'group' || !hidesPeer(me, c.callerId === me ? c.calleeId : c.callerId));
  const peerIds = calls.flatMap((c) => {
    if (c.scope === 'group') return [];
    return [c.callerId === me ? c.calleeId : c.callerId];
  });
  const users = await User.find({ _id: { $in: [...new Set(peerIds)] } }).select(PUBLIC_USER_FIELDS).lean();
  const map = new Map(users.map((u) => [u._id, u]));
  return res.json({
    calls: calls.map((c) => {
      const outgoing = c.callerId === me;
      const group = c.scope === 'group';
      const peerId = outgoing ? c.calleeId : c.callerId;
      return {
        id: c._id,
        media: c.media,
        status: c.status,
        outgoing,
        group,
        chatId: c.chatId || null,
        groupTitle: c.groupTitle || '',
        missed: !outgoing && ['missed', 'ringing'].includes(c.status),
        startedAt: c.startedAt,
        answeredAt: c.answeredAt,
        endedAt: c.endedAt,
        durationSec:
          c.answeredAt && c.endedAt ? Math.max(0, Math.round((c.endedAt - c.answeredAt) / 1000)) : 0,
        peer: group
          ? { id: c.chatId, displayName: c.groupTitle || 'Group' }
          : publicUser(map.get(peerId), req.user) || { id: peerId },
      };
    }),
  });
});

export default router;
