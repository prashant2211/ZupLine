import { Router } from 'express';
import { Message } from '../models/Message.js';
import { Chat } from '../models/Chat.js';
import { Outbox } from '../models/Outbox.js';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { getSnowflake } from '../services/ids/snowflake.js';
import { env } from '../config/env.js';
import { DeduplicationWindow } from '../services/storage/dedup.js';
import { VectorClock, LamportClock } from '../services/clocks/vectorClock.js';
import { keyedPartition } from '../services/hashing/consistentHash.js';
import { TransactionalOutbox } from '../services/outbox/transactionalOutbox.js';
import { emitToUsers, isUserOnline } from '../services/realtime.js';
import { deleteMedia } from '../services/media/s3.js';
import { Media } from '../models/Media.js';
import { wipeMessageDoc, stripChatPreview, stillNeeded } from '../services/media/purge.js';
import { applyChatReceipts, mergeReceipt, rollupReceipts } from '../services/receipts.js';
import { hiddenChatIds, isHidden, isLocked } from '../services/hidden.js';
import { notifyMessagePush } from '../services/push/fcm.js';
import { isBusinessUser } from '../services/platform/business.js';
import { fail } from '../services/errors.js';

const router = Router();
const dedup = new DeduplicationWindow({ windowMs: env.dedupWindowMs });
export const messageOutbox = new TransactionalOutbox({ OutboxModel: Outbox });

/** Previews larger than this are dropped rather than truncated (truncated ciphertext can't decrypt). */
const MAX_PREVIEW_CIPHER = 4096;

router.use(requireAuth);

/** A locked hidden chat looks like one that was never used. Sending still works, as it would there. */
router.use('/:chatId', (req, res, next) => {
  if (!isLocked(req, req.params.chatId)) return next();
  if (req.path === '/') return req.method === 'GET' ? res.json({ messages: [], nextBefore: null }) : next();
  if (req.path === '/missing') return res.json({ missing: [] });
  return res.status(404).json({ error: 'Message not found' });
});

/** Phones are not told about a message in a chat they hide, so the server confirms delivery. */
function confirmForHiders(chat, senderId) {
  for (const uid of participantIds(chat)) {
    if (uid === senderId || !isHidden(uid, chat._id) || !isUserOnline(uid)) continue;
    setTimeout(async () => {
      try {
        if (!(await applyChatReceipts(Message, chat, uid, { read: false }))) return;
        emitToUsers(participantIds(chat), { t: 'chat.receipts', chatId: chat._id, status: 'delivered', by: uid, at: new Date() });
      } catch (err) {
        console.error('[messages] delivery for hidden chat failed', err.message);
      }
    }, 800);
  }
}

async function assertChatMember(chatId, userId) {
  const chat = await Chat.findById(chatId);
  if (!chat) return null;
  if (!chat.participants.some((p) => String(p.userId) === String(userId))) return null;
  return chat;
}

const pollState = (m) => ({ votes: (m.votes || []).map((v) => ({ userId: v.userId, data: v.data })), pollClosed: Boolean(m.pollClosed) });

export function serializeMessage(m, me) {
  const deleted = Boolean(m.deletedForEveryone);
  const viewOnce = Boolean(m.viewOnce);
  const viewOnceOpened = Boolean(m.viewOnceOpenedAt);
  const hideMedia = deleted || (viewOnce && viewOnceOpened);
  return {
    id: m._id,
    chatId: m.chatId,
    senderId: m.senderId,
    ciphertext: deleted ? '' : m.ciphertext,
    contentType: m.contentType,
    mediaKey: hideMedia ? null : m.mediaKey,
    mediaMeta: hideMedia ? null : m.mediaMeta,
    lamport: m.lamport,
    replyToId: m.replyToId,
    status: m.status,
    createdAt: m.createdAt,
    deliveredAt: m.deliveredAt || null,
    readAt: m.readAt || null,
    receipts: (m.receipts || []).map((r) => ({
      userId: r.userId,
      deliveredAt: r.deliveredAt || null,
      readAt: r.readAt || null,
    })),
    clientMsgId: m.clientMsgId,
    forwarded: Boolean(m.forwarded),
    deletedForEveryone: deleted,
    reactions: (m.reactions || []).map((r) => ({ userId: r.userId, emoji: r.emoji })),
    starred: (m.starredBy || []).includes(me),
    viewOnce,
    viewOnceOpened,
    ...(m.extra && !deleted ? { extra: m.extra } : {}),
    ...(m.contentType === 'poll' && !deleted ? pollState(m) : {}),
  };
}

const participantIds = (chat) => chat.participants.map((p) => p.userId);

router.get('/starred', rateLimitMiddleware, async (req, res) => {
  const me = req.user._id;
  const messages = await Message.find({ starredBy: me, chatId: { $nin: hiddenChatIds(me) }, deletedFor: { $ne: me }, deletedForEveryone: { $ne: true } })
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();
  return res.json({ messages: messages.map((m) => serializeMessage(m, me)) });
});

router.get('/:chatId', rateLimitMiddleware, async (req, res) => {
  const me = req.user._id;
  const chat = await assertChatMember(req.params.chatId, me);
  if (!chat) return res.status(403).json({ error: 'Forbidden' });

  const limit = Math.min(Number(req.query.limit) || 60, 200);
  const before = req.query.before ? new Date(String(req.query.before)) : null;
  const clearedAt = chat.participants.find((p) => p.userId === me)?.clearedAt;
  const query = { chatId: chat._id, deletedFor: { $ne: me } };
  const createdAt = {};
  if (before) createdAt.$lt = before;
  if (clearedAt) createdAt.$gt = clearedAt;
  if (Object.keys(createdAt).length) query.createdAt = createdAt;

  const messages = await Message.find(query).sort({ createdAt: -1 }).limit(limit).lean();
  // Return oldest-first for UI virtualization
  messages.reverse();
  return res.json({
    messages: messages.map((m) => serializeMessage(m, me)),
    nextBefore: messages[0]?.createdAt || null,
  });
});

router.post('/:chatId', rateLimitMiddleware, async (req, res) => {
  try {
    const chat = await assertChatMember(req.params.chatId, req.user._id);
    if (!chat) return res.status(403).json({ error: 'Forbidden' });

    const {
      ciphertext,
      contentType = 'text',
      mediaKey,
      mediaMeta,
      idempotencyKey,
      clientMsgId,
      replyToId,
      forwarded,
      viewOnce,
      vectorClock: clientVc,
      notifyPreview,
    } = req.body || {};

    if (!ciphertext || !idempotencyKey) {
      return res.status(400).json({ error: 'ciphertext and idempotencyKey required' });
    }
    if (contentType === 'system') return res.status(400).json({ error: 'Invalid content type' });
    if (contentType === 'poll' && participantIds(chat).some(isBusinessUser)) return res.status(400).json({ error: 'A poll cannot be sent to a business' });
    const needsMedia = ['image', 'video', 'audio', 'voice', 'document'].includes(contentType);
    if (needsMedia && !mediaKey) {
      return res.status(400).json({ error: 'mediaKey required for this message type' });
    }

    const cached = dedup.get(idempotencyKey);
    if (cached) return res.status(200).json({ message: cached, duplicate: true });

    const existing = await Message.findOne({ idempotencyKey }).lean();
    if (existing) {
      const payload = serializeMessage(existing, req.user._id);
      dedup.set(idempotencyKey, payload);
      return res.status(200).json({ message: payload, duplicate: true });
    }

    const id = getSnowflake(env).nextId();
    const vc = new VectorClock(req.user._id);
    const stored = chat.vectorClock instanceof Map ? Object.fromEntries(chat.vectorClock) : chat.vectorClock;
    vc.merge(stored || {});
    if (clientVc && typeof clientVc === 'object') vc.merge(clientVc);
    const merged = { ...vc.clock };
    const lamport = new LamportClock(req.user._id);
    lamport.update(chat.lamport || 0);

    const doc = await Message.create({
      _id: id,
      chatId: chat._id,
      senderId: req.user._id,
      ciphertext,
      contentType,
      mediaKey,
      mediaMeta,
      idempotencyKey,
      clientMsgId,
      replyToId,
      forwarded: Boolean(forwarded),
      viewOnce: Boolean(viewOnce) && (contentType === 'image' || contentType === 'video'),
      lamport: lamport.time,
      vectorClock: merged,
      partition: keyedPartition(chat._id, 64),
      status: 'sent',
    });

    // One direct update. Saving the whole chat fails when two messages arrive at the same time.
    await Chat.updateOne(
      { _id: chat._id },
      {
        $set: {
          lastMessageAt: doc.createdAt,
          lastMessagePreviewCipher: ciphertext.length <= MAX_PREVIEW_CIPHER ? ciphertext : '',
          lastMessageId: doc._id,
          lastMessageType: contentType,
          lastMessageSenderId: req.user._id,
          vectorClock: merged,
          'participants.$[].hidden': false,
        },
        $max: { lamport: lamport.time },
      },
    );

    if (mediaKey) {
      await Media.findOneAndUpdate(
        { key: mediaKey },
        { $set: { messageId: doc._id, chatId: chat._id, userId: req.user._id } },
      );
    }

    const payload = serializeMessage(doc.toObject(), req.user._id);
    dedup.set(idempotencyKey, payload);

    const preview = String(notifyPreview || '')
      .replace(/[\u0000-\u001F]+/g, ' ')
      .trim()
      .slice(0, 180);
    const fanout = {
      ...payload,
      participantIds: participantIds(chat),
      chatType: chat.type,
      notifyPreview: preview,
    };
    await messageOutbox.enqueue(null, {
      aggregateType: 'message',
      aggregateId: doc._id,
      type: 'message.created',
      payload: fanout,
      sagaId: `msg-${doc._id}`,
    });
    notifyMessagePush(fanout).catch((err) => console.error('[push]', err.message || err));
    confirmForHiders(chat, req.user._id);

    return res.status(201).json({ message: payload, duplicate: false });
  } catch (err) {
    if (err?.code === 11000) {
      const existing = await Message.findOne({ idempotencyKey: req.body?.idempotencyKey }).lean();
      return res.status(200).json({
        message: existing ? serializeMessage(existing, req.user._id) : null,
        duplicate: true,
      });
    }
    return fail(res, err);
  }
});

async function loadMessage(req, res) {
  const chat = await assertChatMember(req.params.chatId, req.user._id);
  if (!chat) {
    res.status(403).json({ error: 'Forbidden' });
    return {};
  }
  const msg = await Message.findOne({ _id: req.params.messageId, chatId: chat._id });
  if (!msg) {
    res.status(404).json({ error: 'Message not found' });
    return {};
  }
  return { chat, msg };
}

function emitUpdated(chat, msg, more = {}) {
  emitToUsers(participantIds(chat), {
    t: 'message.updated',
    payload: {
      id: msg._id,
      chatId: msg.chatId,
      reactions: (msg.reactions || []).map((r) => ({ userId: r.userId, emoji: r.emoji })),
      deletedForEveryone: Boolean(msg.deletedForEveryone),
      viewOnce: Boolean(msg.viewOnce),
      viewOnceOpened: Boolean(msg.viewOnceOpenedAt),
      mediaKey: msg.viewOnceOpenedAt ? null : msg.mediaKey,
      ...more,
    },
  });
}

/** Recipient viewed a view-once photo — delete the media so it cannot be opened again. */
router.post('/:chatId/:messageId/view-once', rateLimitMiddleware, async (req, res) => {
  const { chat, msg } = await loadMessage(req, res);
  if (!msg) return;
  if (!msg.viewOnce) return res.status(400).json({ error: 'Not a view-once message' });
  if (msg.senderId === req.user._id) return res.json({ ok: true, already: true });
  if (msg.viewOnceOpenedAt) return res.json({ ok: true, already: true });

  const key = msg.mediaKey;
  msg.viewOnceOpenedAt = new Date();
  msg.mediaKey = undefined;
  msg.mediaMeta = undefined;
  await msg.save();
  if (key) {
    try {
      await deleteMedia(key);
    } catch (_) {}
    try {
      await Media.deleteOne({ key });
    } catch (_) {}
  }
  emitUpdated(chat, msg);
  return res.json({ ok: true });
});

/** Set (or clear with empty emoji) my reaction. */
router.post('/:chatId/:messageId/react', rateLimitMiddleware, async (req, res) => {
  const { chat, msg } = await loadMessage(req, res);
  if (!msg) return;
  const emoji = String(req.body?.emoji || '').slice(0, 16);
  msg.reactions = (msg.reactions || []).filter((r) => r.userId !== req.user._id);
  if (emoji) msg.reactions.push({ userId: req.user._id, emoji });
  await msg.save();
  emitUpdated(chat, msg);
  return res.json({ ok: true, reactions: msg.reactions });
});

/** `vote` is my encrypted choice, or empty to take it back. `close` ends the poll. */
router.post('/:chatId/:messageId/vote', rateLimitMiddleware, async (req, res) => {
  const { chat, msg } = await loadMessage(req, res);
  if (!msg) return;
  if (msg.contentType !== 'poll') return res.status(400).json({ error: 'This is not a poll' });
  const me = req.user._id;
  let change;
  if (req.body?.close === true) {
    if (msg.senderId !== me) return res.status(403).json({ error: 'Only the person who made the poll can end it' });
    change = [{ $set: { pollClosed: true } }];
  } else {
    const data = req.body?.vote;
    if (typeof data !== 'string' || (data && !/^[\w+/=-]{40,400}$/.test(data))) return res.status(400).json({ error: 'Choose an answer' });
    // One step in the database, so that people who vote at the same moment never lose a vote.
    const others = { $filter: { input: { $ifNull: ['$votes', []] }, cond: { $ne: ['$$this.userId', { $literal: me }] } } };
    change = [{ $set: { votes: { $concatArrays: [others, data ? [{ userId: { $literal: me }, data: { $literal: data } }] : []] } } }];
  }
  const now = await Message.findOneAndUpdate(
    { _id: msg._id, ...(req.body?.close === true ? {} : { pollClosed: { $ne: true } }) },
    change,
    { new: true },
  );
  if (!now) return res.status(409).json({ error: 'This poll has ended' });
  emitUpdated(chat, now, pollState(now));
  return res.json({ ok: true, ...pollState(now) });
});

router.post('/:chatId/:messageId/star', rateLimitMiddleware, async (req, res) => {
  const { msg } = await loadMessage(req, res);
  if (!msg) return;
  const me = req.user._id;
  const starred = Boolean(req.body?.starred);
  msg.starredBy = (msg.starredBy || []).filter((u) => u !== me);
  if (starred) msg.starredBy.push(me);
  await msg.save();
  return res.json({ ok: true, starred });
});

/** Which of these ids are gone from the server (purged). */
router.post('/:chatId/missing', rateLimitMiddleware, async (req, res) => {
  const chat = await assertChatMember(req.params.chatId, req.user._id);
  if (!chat) return res.status(403).json({ error: 'Forbidden' });
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(String).filter(Boolean).slice(0, 500);
  if (!ids.length) return res.json({ missing: [] });
  const found = await Message.find({ _id: { $in: ids }, chatId: chat._id }).select('_id').lean();
  const have = new Set(found.map((m) => String(m._id)));
  return res.json({ missing: ids.filter((id) => !have.has(id)) });
});

/** scope=me hides it for me; scope=everyone (sender only) wipes ciphertext, S3, and the row. */
router.post('/:chatId/:messageId/delete', rateLimitMiddleware, async (req, res) => {
  const { chat, msg } = await loadMessage(req, res);
  if (!msg) return;
  const me = req.user._id;
  if (req.body?.scope === 'everyone') {
    if (msg.senderId !== me) return res.status(403).json({ error: 'You can only delete your own messages for everyone' });
    const payload = {
      id: msg._id,
      chatId: msg.chatId,
      senderId: msg.senderId,
      reactions: [],
      deletedForEveryone: true,
      mediaKey: null,
    };
    await stripChatPreview(chat, msg._id);
    await wipeMessageDoc(msg);
    emitToUsers(participantIds(chat), { t: 'message.updated', payload });
    return res.json({ ok: true });
  }
  if (!msg.deletedFor.includes(me)) msg.deletedFor.push(me);
  await msg.save();
  if (!stillNeeded(chat, msg)) {
    const payload = {
      id: msg._id,
      chatId: msg.chatId,
      senderId: msg.senderId,
      reactions: [],
      deletedForEveryone: true,
      mediaKey: null,
    };
    await stripChatPreview(chat, msg._id);
    await wipeMessageDoc(msg);
    emitToUsers(participantIds(chat), { t: 'message.updated', payload });
  }
  return res.json({ ok: true });
});

router.post('/:chatId/:messageId/receipt', rateLimitMiddleware, async (req, res) => {
  const { type } = req.body || {}; // delivered | read
  const chat = await assertChatMember(req.params.chatId, req.user._id);
  if (!chat) return res.status(403).json({ error: 'Forbidden' });
  const msg = await Message.findOne({ _id: req.params.messageId, chatId: chat._id });
  if (!msg) return res.status(404).json({ error: 'Message not found' });
  const receipts = mergeReceipt(msg.receipts, req.user._id, { delivered: true, read: type === 'read' });
  const roll = rollupReceipts(chat, msg, receipts);
  await Message.updateOne({ _id: msg._id }, { $set: roll });
  emitToUsers(participantIds(chat), {
    t: 'chat.receipts',
    chatId: chat._id,
    status: roll.status || (type === 'read' ? 'read' : 'delivered'),
    by: req.user._id,
    at: new Date(),
  });

  return res.json({ ok: true });
});

export default router;
