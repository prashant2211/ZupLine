import { Router } from 'express';
import { Chat } from '../models/Chat.js';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { listChats } from './chats.js';
import { emitToUsers } from '../services/realtime.js';
import { requestOtp, verifyOtp } from '../services/otp/otp.js';
import {
  changePin,
  clearGuard,
  closeSession,
  hideChat,
  isHidden,
  isHiddenReady,
  openWithPin,
  openedChatIds,
  opens,
  requestSession,
  unhideChat,
} from '../services/hidden.js';

const RESET = 'hidden-pin';
const isPin = (v) => typeof v === 'string' && /^\d{4}$/.test(v);
const handle = (fn) => (req, res, next) => fn(req, res).catch(next);

const router = Router();
router.use(requireAuth, rateLimitMiddleware);
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isHiddenReady()) return res.status(503).json({ error: 'Hidden chats are not set up on the server yet' });
  return next();
});

router.post('/', handle(async (req, res) => {
  const { chatId, pin } = req.body || {};
  if (!isPin(pin)) return res.status(400).json({ error: 'PIN must be 4 digits' });
  const me = String(req.user._id);
  const chat = await Chat.findById(String(chatId || '')).lean();
  const ids = (chat?.participants || []).map((p) => String(p.userId));
  if (!ids.includes(me)) return res.status(404).json({ error: 'Not found' });
  const peerId = ids.find((id) => id !== me);
  if (chat.type !== 'direct' || !peerId) return res.status(400).json({ error: 'Only people can be hidden, not groups' });
  // Already hidden: keep its PIN. Answering differently, or replacing it, would open it to anyone.
  if (!isHidden(me, chat._id)) {
    try {
      await hideChat({ userId: me, chatId: chat._id, peerId, pin });
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
    emitToUsers([me], { t: 'chat.hidden', chatId: chat._id });
  }
  return res.json({ ok: true });
}));

router.post('/open', handle(async (req, res) => {
  const pin = req.body?.pin;
  if (!isPin(pin)) return res.status(400).json({ error: 'PIN must be 4 digits' });
  const out = await openWithPin(req.user._id, pin);
  if (out.waitMins) {
    const wait = out.waitMins < 60 ? `${out.waitMins} min` : `${Math.ceil(out.waitMins / 60)} h`;
    return res.status(429).json({ error: `Too many tries. Try again in ${wait}.` });
  }
  return res.json(out.token ? { open: true, token: out.token } : { open: false });
}));

router.post('/close', handle(async (req, res) => {
  closeSession(req.body?.token);
  return res.json({ ok: true });
}));

/** Forgot PIN. Answers the same whether or not anyone is hidden. */
router.post('/reset/request', handle(async (req, res) => {
  const out = await requestOtp({ phone: req.user.phone, countryCode: req.user.countryCode, purpose: RESET });
  return res.json({ ok: true, ...out });
}));

router.post('/reset/verify', handle(async (req, res) => {
  const { otp, pin } = req.body || {};
  if (!isPin(pin)) return res.status(400).json({ error: 'PIN must be 4 digits' });
  await verifyOtp({ phone: req.user.phone, countryCode: req.user.countryCode, otp, purpose: RESET });
  await changePin(req.user._id, pin);
  await clearGuard(req.user._id);
  return res.json({ ok: true });
}));

// Everything below needs an opened session.
router.use((req, res, next) => {
  req.hidden = requestSession(req);
  if (!req.hidden) return res.status(423).json({ error: 'Locked' });
  return next();
});

router.get('/chats', handle(async (req, res) => {
  const ids = new Set(openedChatIds(req.hidden));
  return res.json({ chats: await listChats(req, (c) => ids.has(String(c._id))) });
}));

router.post('/pin', handle(async (req, res) => {
  if (!isPin(req.body?.pin)) return res.status(400).json({ error: 'PIN must be 4 digits' });
  await changePin(req.user._id, req.body.pin, req.hidden);
  return res.json({ ok: true });
}));

router.delete('/:chatId', handle(async (req, res) => {
  const { chatId } = req.params;
  if (!opens(req.hidden, chatId)) return res.status(404).json({ error: 'Not found' });
  await unhideChat(req.user._id, chatId);
  emitToUsers([req.user._id], { t: 'chat.updated', chatId });
  return res.json({ ok: true });
}));

export default router;
