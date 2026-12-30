import { Router } from 'express';
import { Chat } from '../models/Chat.js';
import { User } from '../models/User.js';
import { Message } from '../models/Message.js';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { getSnowflake } from '../services/ids/snowflake.js';
import { env } from '../config/env.js';
import { keyedPartition, ConsistentHashRing, powerOfTwoChoices } from '../services/hashing/consistentHash.js';
import { LamportClock } from '../services/clocks/vectorClock.js';
import { emitToUsers } from '../services/realtime.js';
import { PUBLIC_USER_FIELDS, publicUser } from '../services/userView.js';
import { purgeOrphansInChat } from '../services/media/purge.js';
import { hiddenChatIds, isHidden, isLocked } from '../services/hidden.js';
import { applyChatReceipts } from '../services/receipts.js';
import { isBusinessUser } from '../services/platform/business.js';
import { noteActivity, usesChanged } from '../services/admin/people.js';

const router = Router();
const ring = new ConsistentHashRing(['shard-a', 'shard-b', 'shard-c', 'shard-d']);
const shardLoad = { 'shard-a': 0, 'shard-b': 0, 'shard-c': 0, 'shard-d': 0 };

function pickShard(chatKey) {
  // Prefer consistent hash; fall back with power of two choices under imbalance
  const primary = ring.getNode(chatKey);
  const candidates = ['shard-a', 'shard-b', 'shard-c', 'shard-d'];
  const pot = powerOfTwoChoices(candidates, (s) => shardLoad[s] || 0);
  const chosen = shardLoad[primary] > (shardLoad[pot] || 0) * 1.5 ? pot : primary;
  shardLoad[chosen] = (shardLoad[chosen] || 0) + 1;
  return chosen;
}

const participantIds = (chat) => chat.participants.map((p) => String(p.userId));
const myPart = (chat, me) => chat.participants.find((p) => String(p.userId) === String(me));
const isAdmin = (chat, me) => ['admin', 'owner'].includes(myPart(chat, me)?.role);

/** Visible to a member unless they deleted it and nothing new arrived since. */
function visibleTo(chat, me) {
  const p = myPart(chat, me);
  if (!p) return false;
  if (!p.hidden) return true;
  return p.clearedAt && chat.lastMessageAt && chat.lastMessageAt > p.clearedAt;
}

async function loadUsers(ids) {
  if (!ids.length) return new Map();
  const users = await User.find({ _id: { $in: [...new Set(ids)] } }).select(PUBLIC_USER_FIELDS).lean();
  return new Map(users.map((u) => [String(u._id), u]));
}

function serializeChat(c, me, { users, unread = 0, lastStatus = null, viewer = null }) {
  const p = myPart(c, me) || {};
  const out = {
    id: c._id,
    type: c.type,
    title: c.title,
    titleCipher: c.titleCipher,
    avatarKey: c.avatarKey,
    createdBy: c.createdBy,
    participants: c.participants.map((x) => ({
      userId: x.userId,
      role: x.role,
      joinedAt: x.joinedAt,
      encryptedSessionBlob: x.encryptedSessionBlob,
      sessionWrappedBy: x.sessionWrappedBy,
    })),
    lastMessageAt: c.lastMessageAt,
    lastMessagePreviewCipher: c.lastMessagePreviewCipher,
    lastMessageId: c.lastMessageId,
    lastMessageType: c.lastMessageType,
    lastMessageSenderId: c.lastMessageSenderId,
    lastMessageStatus: lastStatus,
    lamport: c.lamport,
    unreadCount: unread,
    settings: {
      pinned: Boolean(p.pinnedAt),
      pinnedAt: p.pinnedAt || null,
      muted: Boolean(p.mutedUntil && p.mutedUntil > new Date()),
      mutedUntil: p.mutedUntil || null,
      archived: Boolean(p.archived),
      markedUnread: Boolean(p.markedUnread),
      clearedAt: p.clearedAt || null,
    },
    peer: null,
    members: [],
  };
  if (c.type === 'direct') {
    const peerId = participantIds(c).find((id) => id !== String(me));
    out.peer = publicUser(users.get(String(peerId)), viewer);
  } else {
    out.members = c.participants
      .map((x) => {
        const u = users.get(String(x.userId));
        return u ? { ...publicUser(u, viewer), role: x.role } : null;
      })
      .filter(Boolean);
  }
  return out;
}

/** Creates a plaintext system event (e.g. "X added Y") inside a group. */
async function systemMessage(chat, actorId, event) {
  const id = getSnowflake(env).nextId();
  const doc = await Message.create({
    _id: id,
    chatId: chat._id,
    senderId: actorId,
    ciphertext: JSON.stringify({ ...event, by: actorId }),
    contentType: 'system',
    idempotencyKey: `sys-${id}`,
    partition: keyedPartition(chat._id, 64),
    status: 'read',
  });
  chat.lastMessageAt = doc.createdAt;
  chat.lastMessagePreviewCipher = doc.ciphertext;
  chat.lastMessageId = doc._id;
  chat.lastMessageType = 'system';
  chat.lastMessageSenderId = actorId;
  return {
    id: doc._id,
    chatId: doc.chatId,
    senderId: doc.senderId,
    ciphertext: doc.ciphertext,
    contentType: 'system',
    status: 'read',
    createdAt: doc.createdAt,
  };
}

async function announce(chat, extraUserIds = []) {
  emitToUsers([...participantIds(chat), ...extraUserIds], { t: 'chat.updated', chatId: chat._id });
}

/** What a locked hidden chat looks like from outside: the same as a chat that was never used. */
function asUnused(chat) {
  const c = chat.toObject ? chat.toObject() : { ...chat };
  for (const k of ['lastMessagePreviewCipher', 'lastMessageId', 'lastMessageType', 'lastMessageSenderId']) delete c[k];
  c.lastMessageAt = new Date();
  c.participants = c.participants.map(({ userId, role, joinedAt }) => ({ userId, role, joinedAt }));
  return c;
}

router.use(requireAuth);

router.use('/:chatId', (req, res, next) => {
  if (!isLocked(req, req.params.chatId)) return next();
  if (req.method === 'GET') return next();
  // Nothing about it may change while it is locked.
  return res.json({ ok: true, updated: 0 });
});

router.get('/', rateLimitMiddleware, async (req, res) => {
  const hidden = new Set(hiddenChatIds(req.user._id));
  return res.json({ chats: await listChats(req, (c) => !hidden.has(String(c._id))) });
});

/** My chats that `pick` accepts. Messages in the others still count as delivered. */
export async function listChats(req, pick) {
  const me = req.user._id;
  const chats = await Chat.find({ 'participants.userId': me }).sort({ lastMessageAt: -1 }).limit(300).lean();
  const reached = chats.filter((c) => visibleTo(c, me));
  const visible = reached.filter(pick);
  const reachedIds = reached.map((c) => c._id);
  const chatIds = visible.map((c) => c._id);

  // Fetching the chat list means this device has received everything pending.
  const pendingChats = reachedIds.length
    ? await Message.distinct('chatId', { chatId: { $in: reachedIds }, senderId: { $ne: me }, status: 'sent' })
    : [];
  if (pendingChats.length) {
    const at = new Date();
    for (const cid of pendingChats) {
      const c = reached.find((x) => x._id === cid);
      if (!c) continue;
      const n = await applyChatReceipts(Message, c, me, { read: false });
      if (n) emitToUsers(participantIds(c), { t: 'chat.receipts', chatId: cid, status: 'delivered', by: me, at });
    }
  }

  const unreadRows = chatIds.length
    ? await Message.aggregate([
        {
          $match: {
            chatId: { $in: chatIds },
            senderId: { $ne: me },
            status: { $ne: 'read' },
            contentType: { $ne: 'system' },
            deletedFor: { $ne: me },
          },
        },
        { $project: { chatId: 1, createdAt: 1 } },
      ])
    : [];
  const unreadByChat = new Map();
  for (const r of unreadRows) {
    const c = visible.find((x) => x._id === r.chatId);
    const clearedAt = c && myPart(c, me)?.clearedAt;
    if (clearedAt && r.createdAt <= clearedAt) continue;
    unreadByChat.set(r.chatId, (unreadByChat.get(r.chatId) || 0) + 1);
  }

  const lastIds = visible.map((c) => c.lastMessageId).filter(Boolean);
  const lastMsgs = lastIds.length
    ? await Message.find({ _id: { $in: lastIds } }).select('_id status deletedForEveryone').lean()
    : [];
  const lastById = new Map(lastMsgs.map((m) => [m._id, m]));

  const users = await loadUsers(visible.flatMap((c) => participantIds(c)));

  return visible.map((c) => {
    const last = lastById.get(c.lastMessageId);
    const s = serializeChat(c, me, {
      users,
      viewer: req.user,
      unread: unreadByChat.get(c._id) || 0,
      lastStatus: last?.status || null,
    });
    if (last?.deletedForEveryone) s.lastMessageType = 'deleted';
    return s;
  });
}

router.post('/direct', rateLimitMiddleware, async (req, res) => {
  try {
    const me = req.user._id;
    const { peerUserId, peerPhone, peerCountryCode, encryptedSessionBlob } = req.body || {};
    let peer = null;
    if (peerUserId) peer = await User.findById(peerUserId);
    else if (peerPhone) {
      const phone = String(peerPhone).replace(/\D/g, '');
      peer = await User.findOne({ phone });
      if (!peer && peerCountryCode) {
        const cc = String(peerCountryCode).replace(/\D/g, '');
        if (phone.startsWith(cc)) peer = await User.findOne({ phone: phone.slice(cc.length) });
      }
    }
    if (!peer) return res.status(404).json({ error: 'User not found' });
    if (peer._id === me) return res.status(400).json({ error: 'Cannot chat with self' });

    let chat = await Chat.findOne({
      type: 'direct',
      'participants.userId': { $all: [me, peer._id] },
      $expr: { $eq: [{ $size: '$participants' }, 2] },
    });
    let existing = true;
    if (chat && isHidden(me, chat._id)) {
      const users = await loadUsers(participantIds(chat));
      return res.status(201).json({ chat: serializeChat(asUnused(chat), me, { users, viewer: req.user }), existing: false });
    }
    if (chat) {
      const p = myPart(chat, me);
      if (p?.hidden) {
        p.hidden = false;
        await chat.save();
      }
    } else {
      existing = false;
      const id = getSnowflake(env).nextId();
      const partitionKey = keyedPartition([me, peer._id].sort().join(':'), 64);
      const clock = new LamportClock(me);
      chat = await Chat.create({
        _id: id,
        type: 'direct',
        participants: [
          { userId: me, role: 'member', encryptedSessionBlob },
          { userId: peer._id, role: 'member' },
        ],
        createdBy: me,
        partitionKey,
        shard: pickShard(id),
        lastMessageAt: new Date(),
        lamport: clock.tick().time,
      });
      usesChanged([me, peer._id]);
      noteActivity('chat', me, 'Started a chat');
    }
    await User.updateOne({ _id: me }, { $addToSet: { contactIds: peer._id } });
    await User.updateOne({ _id: peer._id }, { $addToSet: { contactIds: me } });
    const users = await loadUsers(participantIds(chat));
    return res.status(existing ? 200 : 201).json({
      chat: serializeChat(chat.toObject(), me, { users, viewer: req.user }),
      existing,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/group', rateLimitMiddleware, async (req, res) => {
  try {
    const me = req.user._id;
    const { title, titleCipher, avatarKey, memberIds = [], encryptedSessionBlobs = {} } = req.body || {};
    if (!title && !titleCipher) return res.status(400).json({ error: 'title required' });
    const uniqueMembers = [...new Set([me, ...memberIds.map(String)])];
    if (uniqueMembers.some(isBusinessUser)) return res.status(400).json({ error: 'A business cannot be in a group' });
    const id = getSnowflake(env).nextId();
    const chat = new Chat({
      _id: id,
      type: 'group',
      title: String(title || 'Group').slice(0, 100),
      titleCipher,
      avatarKey,
      participants: uniqueMembers.map((uid) => ({
        userId: uid,
        role: uid === me ? 'owner' : 'member',
        encryptedSessionBlob: encryptedSessionBlobs[uid],
        sessionWrappedBy: encryptedSessionBlobs[uid] ? me : undefined,
      })),
      createdBy: me,
      partitionKey: keyedPartition(id, 64),
      shard: pickShard(id),
      lastMessageAt: new Date(),
      lamport: 1,
    });
    const sys = await systemMessage(chat, me, {
      event: 'created',
      title: chat.title,
      targets: uniqueMembers.filter((u) => u !== me),
    });
    await chat.save();
    usesChanged(uniqueMembers);
    noteActivity('chat', me, 'Created a group', `${uniqueMembers.length} people`);
    emitToUsers(uniqueMembers, { t: 'message.created', payload: sys });
    await announce(chat);
    const users = await loadUsers(uniqueMembers);
    return res.status(201).json({ chat: serializeChat(chat.toObject(), me, { users, viewer: req.user }) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/broadcast', rateLimitMiddleware, async (req, res) => {
  try {
    const { title, recipientIds = [] } = req.body || {};
    const id = getSnowflake(env).nextId();
    const chat = await Chat.create({
      _id: id,
      type: 'broadcast',
      title: title || 'Broadcast',
      participants: [
        { userId: req.user._id, role: 'owner' },
        ...recipientIds.map((uid) => ({ userId: String(uid), role: 'member' })),
      ],
      createdBy: req.user._id,
      partitionKey: keyedPartition(`${req.user._id}:broadcast`, 64),
      shard: pickShard(id),
      lastMessageAt: new Date(),
      lamport: 1,
    });
    usesChanged(participantIds(chat));
    return res.status(201).json({ chat });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

async function memberChat(req, res) {
  const chat = await Chat.findById(req.params.chatId);
  if (!chat) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  if (!myPart(chat, req.user._id)) {
    res.status(403).json({ error: 'Forbidden' });
    return null;
  }
  return chat;
}

router.get('/:chatId', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  const users = await loadUsers(participantIds(chat));
  const view = isLocked(req, chat._id) ? asUnused(chat) : chat.toObject();
  return res.json({ chat: serializeChat(view, req.user._id, { users, viewer: req.user }) });
});

/** Per-member preferences: pin, mute, archive, mark unread. */
router.patch('/:chatId/settings', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  const p = myPart(chat, req.user._id);
  const { pinned, muted, mutedForHours, archived, markedUnread } = req.body || {};
  if (pinned !== undefined) p.pinnedAt = pinned ? new Date() : null;
  if (muted !== undefined) {
    if (!muted) p.mutedUntil = null;
    else {
      const hours = Number(mutedForHours) || 24 * 365 * 100;
      p.mutedUntil = new Date(Date.now() + hours * 3600_000);
    }
  }
  if (archived !== undefined) p.archived = Boolean(archived);
  if (markedUnread !== undefined) p.markedUnread = Boolean(markedUnread);
  await chat.save();
  emitToUsers([req.user._id], { t: 'chat.updated', chatId: chat._id });
  return res.json({ ok: true });
});

/** Delete chat for me: hide it and drop its history from my view. */
router.delete('/:chatId', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  const p = myPart(chat, req.user._id);
  p.clearedAt = new Date();
  p.hidden = true;
  p.pinnedAt = null;
  p.archived = false;
  p.markedUnread = false;
  await chat.save();
  await purgeOrphansInChat(chat);
  return res.json({ ok: true });
});

/** Clear messages but keep the chat in the list. `{ forEveryone: true }` clears every member. */
router.post('/:chatId/clear', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  const everyone = req.body?.forEveryone === true;
  const at = new Date();
  if (everyone) {
    for (const p of chat.participants) p.clearedAt = at;
    chat.lastMessagePreviewCipher = '';
    chat.lastMessageType = 'deleted';
    chat.lastMessageId = undefined;
    await chat.save();
    await purgeOrphansInChat(chat);
    emitToUsers(participantIds(chat), {
      t: 'chat.cleared',
      chatId: chat._id,
      by: req.user._id,
      everyone: true,
    });
  } else {
    myPart(chat, req.user._id).clearedAt = at;
    await chat.save();
    await purgeOrphansInChat(chat);
    emitToUsers([req.user._id], { t: 'chat.updated', chatId: chat._id });
  }
  return res.json({ ok: true, everyone });
});

router.post('/:chatId/read', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  const me = req.user._id;
  const p = myPart(chat, me);
  if (p.markedUnread) {
    p.markedUnread = false;
    await chat.save();
  }
  const updated = await applyChatReceipts(Message, chat, me, { read: true });
  if (updated) {
    emitToUsers(participantIds(chat), {
      t: 'chat.receipts',
      chatId: chat._id,
      status: 'read',
      by: me,
      at: new Date(),
    });
  }
  return res.json({ ok: true, updated });
});

router.post('/:chatId/delivered', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  const me = req.user._id;
  const updated = await applyChatReceipts(Message, chat, me, { read: false });
  if (updated) {
    emitToUsers(participantIds(chat), {
      t: 'chat.receipts',
      chatId: chat._id,
      status: 'delivered',
      by: me,
      at: new Date(),
    });
  }
  return res.json({ ok: true, updated });
});

/** Group: rename / change icon (admins). */
router.patch('/:chatId', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  if (chat.type !== 'group') return res.status(400).json({ error: 'Not a group' });
  if (!isAdmin(chat, req.user._id)) return res.status(403).json({ error: 'Only admins can edit the group' });
  const { title, avatarKey } = req.body || {};
  const events = [];
  if (title && String(title).trim() && title !== chat.title) {
    chat.title = String(title).trim().slice(0, 100);
    events.push(await systemMessage(chat, req.user._id, { event: 'renamed', title: chat.title }));
  }
  if (avatarKey !== undefined) {
    chat.avatarKey = avatarKey || undefined;
    events.push(await systemMessage(chat, req.user._id, { event: 'icon' }));
  }
  await chat.save();
  for (const e of events) emitToUsers(participantIds(chat), { t: 'message.created', payload: e });
  await announce(chat);
  return res.json({ ok: true });
});

/** Fill (or replace) group session wraps for members. */
router.post('/:chatId/session-keys', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  if (chat.type !== 'group') return res.status(400).json({ error: 'Not a group' });
  const wraps = Array.isArray(req.body?.wraps) ? req.body.wraps : [];
  const replace = Boolean(req.body?.replace);
  let n = 0;
  for (const w of wraps) {
    const uid = String(w?.userId || '');
    const blob = String(w?.blob || '');
    if (!uid || !blob) continue;
    const p = myPart(chat, uid);
    if (!p) continue;
    if (p.encryptedSessionBlob && !replace) continue;
    p.encryptedSessionBlob = blob;
    p.sessionWrappedBy = req.user._id;
    n++;
  }
  if (n) await chat.save();
  return res.json({ ok: true, filled: n });
});

/** Group: add members; caller supplies the group key wrapped for each new member. */
router.post('/:chatId/members', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  const me = req.user._id;
  if (chat.type !== 'group') return res.status(400).json({ error: 'Not a group' });
  if (!isAdmin(chat, me)) return res.status(403).json({ error: 'Only admins can add members' });
  const members = Array.isArray(req.body?.members) ? req.body.members : [];
  const added = [];
  for (const m of members) {
    const uid = String(m.userId || '');
    if (!uid || myPart(chat, uid) || isBusinessUser(uid)) continue;
    chat.participants.push({
      userId: uid,
      role: 'member',
      encryptedSessionBlob: m.blob,
      sessionWrappedBy: m.blob ? me : undefined,
    });
    added.push(uid);
  }
  if (!added.length) return res.json({ ok: true, added: [] });
  const sys = await systemMessage(chat, me, { event: 'added', targets: added });
  await chat.save();
  usesChanged(added);
  emitToUsers(participantIds(chat), { t: 'message.created', payload: sys });
  await announce(chat);
  return res.json({ ok: true, added });
});

/** Group: remove a member (admins) or leave (self). */
router.delete('/:chatId/members/:userId', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  const me = req.user._id;
  const target = req.params.userId;
  if (chat.type !== 'group') return res.status(400).json({ error: 'Not a group' });
  const leaving = target === me;
  if (!leaving && !isAdmin(chat, me)) return res.status(403).json({ error: 'Only admins can remove members' });
  if (!myPart(chat, target)) return res.status(404).json({ error: 'Not a member' });

  const wasAdmin = ['admin', 'owner'].includes(myPart(chat, target).role);
  chat.participants = chat.participants.filter((p) => p.userId !== target);
  if (wasAdmin && chat.participants.length && !chat.participants.some((p) => ['admin', 'owner'].includes(p.role))) {
    chat.participants[0].role = 'admin';
  }
  const sys = await systemMessage(chat, me, leaving ? { event: 'left' } : { event: 'removed', targets: [target] });
  await chat.save();
  usesChanged([target]);
  emitToUsers([...participantIds(chat), target], { t: 'message.created', payload: sys });
  await announce(chat, [target]);
  return res.json({ ok: true });
});

/** Group: promote / demote admin. */
router.patch('/:chatId/members/:userId', rateLimitMiddleware, async (req, res) => {
  const chat = await memberChat(req, res);
  if (!chat) return;
  const me = req.user._id;
  if (!isAdmin(chat, me)) return res.status(403).json({ error: 'Only admins can change roles' });
  const p = myPart(chat, req.params.userId);
  if (!p) return res.status(404).json({ error: 'Not a member' });
  if (p.role === 'owner') return res.status(400).json({ error: 'Group creator stays admin' });
  const role = req.body?.role === 'admin' ? 'admin' : 'member';
  p.role = role;
  const sys = await systemMessage(chat, me, {
    event: role === 'admin' ? 'promoted' : 'demoted',
    targets: [p.userId],
  });
  await chat.save();
  emitToUsers(participantIds(chat), { t: 'message.created', payload: sys });
  await announce(chat);
  return res.json({ ok: true });
});

export default router;
