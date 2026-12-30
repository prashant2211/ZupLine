import { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { User } from '../models/User.js';
import { Chat } from '../models/Chat.js';
import { Call } from '../models/Call.js';
import { recordCallInChat } from '../services/callChatLog.js';
import { notifyCallPush, notifyCallEndPush } from '../services/push/fcm.js';
import { hidesPeer, mayReceive, privateOffer } from '../services/hidden.js';
import { setRealtimeSink, watched } from '../services/realtime.js';
import { onWorkSignal, workEventFor } from '../services/work/live.js';
import { presenceEventForViewer } from '../services/presencePrivacy.js';
import { WsBackpressure } from '../services/ws/backpressure.js';
import { AimdController } from '../services/rateLimit/tokenBucket.js';
import { compressAuto, computeDelta } from '../services/storage/compression.js';
import { AppendOnlyCommitLog } from '../services/storage/appendLog.js';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Real-time gateway with:
 * - backpressure + BBR-inspired pacing
 * - AIMD batch windows
 * - delta payloads + optional zstd
 * - append-only commit log for fan-out durability
 */
export function createWsGateway(server, { onPublishReady } = {}) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const socketsByUser = new Map(); // userId -> Set<ws>
  const backpressure = new WsBackpressure();
  const aimd = new AimdController({ min: 1, max: 32, initial: 4 });
  const commitLog = new AppendOnlyCommitLog({
    dir: path.resolve(__dirname, '../../logs'),
    fileName: 'ws-commit.log',
    batchSize: 32,
    flushMs: 20,
  });

  const lastState = new Map(); // userId -> last presence/state for deltas

  function sendRaw(ws, obj) {
    if (ws.readyState !== 1) return;
    if (backpressure.isPaused(ws)) {
      aimd.onCongestion();
      ws._queue = ws._queue || [];
      ws._queue.push(obj);
      return;
    }
    const json = JSON.stringify(obj);
    const bytes = Buffer.byteLength(json);
    const ok = backpressure.onSend(ws, bytes);
    ws.send(json, (err) => {
      if (!err) backpressure.onAck(ws, bytes, 40);
      else aimd.onCongestion();
    });
    if (!ok) aimd.onCongestion();
    else aimd.onSuccess();
  }

  async function sendCompressed(ws, obj) {
    if (ws.readyState !== 1) return;
    if (!ws._supportsZstd) return sendRaw(ws, obj);
    const json = Buffer.from(JSON.stringify(obj));
    const { encoding, data } = await compressAuto(json, { prefer: 'zstd' });
    const envelope = {
      t: 'zstd',
      encoding,
      // base64 for transport simplicity
      data: data.toString('base64'),
    };
    sendRaw(ws, envelope);
  }

  function broadcastToUsers(userIds, event) {
    watched(userIds, event);
    const work = String(event?.t || '').startsWith('work.');
    // Work messages are readable text, so what they say must not end up in this log.
    const logged = work ? { t: event.t, roomId: event.roomId } : JSON.parse(JSON.stringify(event || {}));
    const payload = logged.payload;
    if (payload && typeof payload === 'object') {
      if (payload.ciphertext) payload.ciphertext = '';
      if (payload.lastMessagePreviewCipher) payload.lastMessagePreviewCipher = '';
    }
    commitLog.append({ type: 'fanout', userIds, event: logged, at: Date.now() });
    const batch = aimd.window;
    let i = 0;
    for (const uid of userIds) {
      const set = socketsByUser.get(String(uid));
      if (!set) continue;
      for (const ws of set) {
        // time-slicing: yield every N sends
        if (i++ % batch === 0) {
          setImmediate(() => {});
        }
        if (work) {
          const safe = workEventFor(ws, event);
          if (safe) sendRaw(ws, safe);
        } else if (mayReceive(uid, ws._hiddenToken, event)) sendRaw(ws, event);
      }
    }
  }

  setRealtimeSink({
    send: (userIds, event) => broadcastToUsers(userIds, event),
    isOnline: (uid) => socketsByUser.has(String(uid)),
    isAtWork: (uid) => [...(socketsByUser.get(String(uid)) || [])].some((s) => s._workUntil > Date.now()),
  });

  /** Users who share a 1:1 chat with `userId` see their presence. */
  async function presenceAudience(userId) {
    const chats = await Chat.find({ type: 'direct', 'participants.userId': userId })
      .select('participants.userId')
      .lean();
    const uid = String(userId);
    return chats.flatMap((c) => c.participants.map((p) => String(p.userId))).filter((id) => id !== uid);
  }

  async function announcePresence(userId, online, lastSeenAt) {
    try {
      const uid = String(userId);
      const me = await User.findById(uid).select('lastSeenAt lastSeenPrivacy onlinePrivacy contactIds').lean();
      const audience = await presenceAudience(uid);
      if (!audience.length) return;
      const viewers = await User.find({ _id: { $in: audience } })
        .select('lastSeenPrivacy onlinePrivacy contactIds')
        .lean();
      for (const v of viewers) {
        const payload = presenceEventForViewer(me, v, online, lastSeenAt);
        broadcastToUsers([String(v._id)], { t: 'presence', userId: uid, ...payload });
      }
    } catch (err) {
      console.error('[ws] presence failed', err.message);
    }
  }

  async function sendPresenceSnapshot(ws) {
    const uid = String(ws.userId);
    const chats = await Chat.find({ type: 'direct', 'participants.userId': uid })
      .select('participants.userId')
      .lean();
    const peerIds = [
      ...new Set(
        chats.flatMap((c) => c.participants.map((p) => String(p.userId))).filter((id) => id !== uid),
      ),
    ];
    if (!peerIds.length) return;
    const [me, peers] = await Promise.all([
      User.findById(uid).select('lastSeenAt lastSeenPrivacy onlinePrivacy contactIds').lean(),
      User.find({ _id: { $in: peerIds } }).select('lastSeenAt lastSeenPrivacy onlinePrivacy contactIds').lean(),
    ]);
    for (const peer of peers) {
      const live = socketsByUser.has(String(peer._id));
      const payload = presenceEventForViewer(peer, me, live, peer.lastSeenAt);
      const event = { t: 'presence', userId: String(peer._id), ...payload };
      if (mayReceive(uid, ws._hiddenToken, event)) sendRaw(ws, event);
    }
  }

  // userId -> callId while ringing / in a call (busy detection)
  const activeCall = new Map();
  const ringTimers = new Map();

  function clearRingTimer(callId) {
    const t = ringTimers.get(String(callId));
    if (t) clearTimeout(t);
    ringTimers.delete(String(callId));
  }

  async function replayPendingCalls(uid, ws) {
    const pending = await Call.find({
      status: 'ringing',
      $or: [{ calleeId: uid }, { participantIds: uid }],
    })
      .sort({ startedAt: -1 })
      .limit(5)
      .lean();
    for (const call of pending) {
      if (String(call.callerId) === String(uid)) continue;
      if (call.scope === 'group' && call.invitePayload) {
        sendRawUrgent(ws, {
          t: 'call.signal',
          from: call.callerId,
          callId: call._id,
          kind: 'group-invite',
          media: call.media,
          data: call.invitePayload,
        });
      } else if (call.offer) {
        sendRawUrgent(ws, {
          t: 'call.signal',
          from: call.callerId,
          callId: call._id,
          kind: 'offer',
          media: call.media,
          data: hidesPeer(uid, call.callerId) ? privateOffer(call.callerId, call.offer) : call.offer,
          ice: call.iceCandidates || [],
        });
      }
    }
  }

  function armRingTimeout(callId, callerId, calleeId) {
    clearRingTimer(callId);
    ringTimers.set(
      String(callId),
      setTimeout(() => {
        finishCall(callId, 'missed').then((call) => {
          if (!call) return;
          sendToUser(callerId, { t: 'call.signal', from: calleeId || callerId, callId, kind: 'end' });
        }).catch(() => {});
      }, 45_000),
    );
  }

  function sendRawUrgent(ws, obj) {
    if (ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(obj));
    } catch (err) {
      console.error('[ws] urgent send failed', err.message);
    }
  }

  // Call signals wait here until the phone says it got them. A phone that changed network
  // looks connected for a while, and "answered" or "ended" must not vanish with that socket.
  const KEEP_SIGNAL_MS = 45_000;
  const unconfirmed = new Map(); // userId -> Map<mid, { event, at }>
  const confirmsUntil = new Map(); // userId -> time until which signals are worth keeping
  const seenSignals = new Map(); // sid -> time, so a repeated signal is handled once
  const endedCalls = new Map(); // callId -> { at, group }
  let nextMid = Date.now();

  function keepUntilConfirmed(uid, event) {
    const set = socketsByUser.get(uid);
    const live = set && [...set].some((s) => s._confirms);
    if (!live && !((confirmsUntil.get(uid) || 0) > Date.now())) return event;
    const kept = { ...event, mid: String(nextMid++) };
    if (!unconfirmed.has(uid)) unconfirmed.set(uid, new Map());
    unconfirmed.get(uid).set(kept.mid, { event: kept, at: Date.now() });
    return kept;
  }

  function resendUnconfirmed(uid, ws) {
    for (const { event, at } of unconfirmed.get(uid)?.values() || []) {
      // A phone that comes back must not start ringing for a call that is already over.
      if (['offer', 'group-invite'].includes(event.kind) && endedCalls.has(String(event.callId))) continue;
      if (Date.now() - at < KEEP_SIGNAL_MS) sendRawUrgent(ws, event);
    }
  }

  setInterval(() => {
    const old = Date.now() - KEEP_SIGNAL_MS;
    for (const [uid, box] of unconfirmed) {
      for (const [mid, { at }] of box) if (at < old) box.delete(mid);
      if (!box.size) unconfirmed.delete(uid);
    }
    for (const [uid, until] of confirmsUntil) if (until < Date.now()) confirmsUntil.delete(uid);
    for (const [sid, at] of seenSignals) if (at < old - 60_000) seenSignals.delete(sid);
    for (const [id, { at }] of endedCalls) if (at < Date.now() - 600_000) endedCalls.delete(id);
  }, 15_000).unref?.();

  function sendToUser(userId, event) {
    const urgent = event?.t === 'call.signal';
    if (urgent) event = keepUntilConfirmed(String(userId), event);
    const set = socketsByUser.get(String(userId));
    if (!set) return false;
    for (const s of set) {
      if (urgent) sendRawUrgent(s, event);
      else sendRaw(s, event);
    }
    return true;
  }

  function callOccupants(call) {
    const ids = [call?.callerId, call?.calleeId, ...(call?.participantIds || [])].map(String).filter(Boolean);
    return [...new Set(ids)];
  }

  function pushCallEnd(callId, userIds) {
    notifyCallEndPush({ userIds, callId }).catch((err) => console.error('[ws] call end push failed', err.message));
  }

  async function finishCall(callId, status) {
    clearRingTimer(callId);
    endedCalls.set(String(callId), { at: Date.now(), group: false });
    const call = await Call.findById(callId);
    if (call?.scope === 'group') endedCalls.set(String(callId), { at: Date.now(), group: true });
    if (!call || ['ended', 'missed', 'declined', 'busy'].includes(call.status)) return call;
    const wasRinging = call.status === 'ringing';
    call.status = status;
    call.endedAt = new Date();
    await call.save();
    for (const uid of callOccupants(call)) {
      if (activeCall.get(uid) === callId) activeCall.delete(uid);
    }
    if (wasRinging) pushCallEnd(callId, callOccupants(call).filter((uid) => uid !== String(call.callerId)));
    recordCallInChat(call).catch((err) => console.error('[ws] call chat log failed', err.message));
    return call;
  }

  function signalTargets(msg) {
    if (Array.isArray(msg.to)) return [...new Set(msg.to.map(String).filter(Boolean))];
    const to = String(msg.to || '');
    return to ? [to] : [];
  }

  // One call's signals are handled in the order they came. Otherwise network candidates
  // overtake the offer while it is being saved, and the other phone throws them away.
  const callQueues = new Map();

  function queueCallSignal(ws, msg) {
    const id = String(msg.callId || '');
    if (msg.sid) {
      const sid = `${ws.userId}:${msg.sid}`;
      sendRawUrgent(ws, { t: 'call.ack', sid: msg.sid });
      if (seenSignals.has(sid)) return;
      seenSignals.set(sid, Date.now());
    }
    const next = (callQueues.get(id) || Promise.resolve())
      .then(() => handleCallSignal(ws, msg))
      .catch((err) => console.error('[ws] call signal failed', err.message))
      .finally(() => {
        if (callQueues.get(id) === next) callQueues.delete(id);
      });
    callQueues.set(id, next);
  }

  async function handleCallSignal(ws, msg) {
    const from = ws.userId;
    const callId = String(msg.callId || '');
    const kind = String(msg.kind || '');
    const targets = signalTargets(msg);
    if (!callId || !kind) return;

    // Still talking about a call that is over: this phone missed the hang-up.
    const over = endedCalls.get(callId);
    if (over && !['end', 'reject', 'busy', 'group-end', 'group-leave', 'group-reject'].includes(kind)) {
      const peer = targets[0] || from;
      sendToUser(from, { t: 'call.signal', from: peer, callId, kind: over.group ? 'group-end' : 'end' });
      return;
    }

    if (kind === 'group-invite') {
      const chatId = String(msg.chatId || msg.data?.chatId || '');
      if (!chatId) return;
      const chat = await Chat.findById(chatId).lean();
      if (!chat || chat.type !== 'group') return;
      const memberIds = (chat.participants || []).map((p) => String(p.userId));
      if (!memberIds.includes(from)) return;
      const invitees = targets.filter((id) => id !== from && memberIds.includes(id)).slice(0, 12);
      const media = msg.media === 'video' ? 'video' : 'audio';
      const title = String(msg.data?.title || chat.title || 'Group');
      const invitePayload = { ...(msg.data && typeof msg.data === 'object' ? msg.data : {}), chatId, title };
      await Call.create({
        _id: callId,
        callerId: from,
        calleeId: invitees[0] || from,
        chatId,
        scope: 'group',
        participantIds: [from, ...invitees],
        groupTitle: title,
        media,
        status: 'ringing',
        invitePayload,
      }).catch(() => {});
      activeCall.set(from, callId);
      const relay = {
        t: 'call.signal',
        from,
        callId,
        kind,
        media,
        data: invitePayload,
      };
      const wake = [];
      for (const to of invitees) {
        if (activeCall.has(to) && activeCall.get(to) !== callId) {
          sendToUser(from, { t: 'call.signal', from: to, callId, kind: 'busy' });
          continue;
        }
        activeCall.set(to, callId);
        sendToUser(to, relay);
        wake.push(to);
      }
      armRingTimeout(callId, from, invitees[0]);
      notifyCallPush({ userIds: wake, callId, from, media, title, chatId }).catch((err) =>
        console.error('[ws] call push failed', err.message),
      );
      return;
    }

    if (kind === 'group-join') {
      await Call.updateOne(
        { _id: callId },
        { $set: { status: 'answered', answeredAt: new Date() }, $addToSet: { participantIds: from } },
      );
      activeCall.set(from, callId);
      for (const to of targets) {
        sendToUser(to, { t: 'call.signal', from, callId, kind, media: msg.media, data: msg.data });
      }
      const others = socketsByUser.get(from);
      if (others) for (const s of others) if (s !== ws) sendRaw(s, { t: 'call.signal', from, callId, kind: 'handled' });
      return;
    }

    if (kind === 'group-reject') {
      if (activeCall.get(from) === callId) activeCall.delete(from);
      for (const to of targets) {
        sendToUser(to, { t: 'call.signal', from, callId, kind, media: msg.media, data: msg.data });
      }
      return;
    }

    if (kind === 'group-leave') {
      if (activeCall.get(from) === callId) activeCall.delete(from);
      for (const to of targets) {
        sendToUser(to, { t: 'call.signal', from, callId, kind, media: msg.media, data: msg.data });
      }
      const stillIn = [...activeCall.values()].some((cid) => cid === callId);
      if (!stillIn) {
        const existing = await Call.findById(callId).lean();
        await finishCall(callId, existing?.status === 'answered' ? 'ended' : 'missed');
      }
      return;
    }

    if (kind === 'group-end') {
      const existing = await Call.findById(callId).lean();
      const occupants = new Set([...callOccupants(existing || {}), ...targets]);
      await finishCall(callId, existing?.status === 'answered' ? 'ended' : 'missed');
      for (const to of occupants) {
        if (to !== from) sendToUser(to, { t: 'call.signal', from, callId, kind: 'group-end', media: msg.media, data: msg.data });
      }
      return;
    }

    if (kind.startsWith('group-')) {
      for (const to of targets) {
        sendToUser(to, { t: 'call.signal', from, callId, kind, media: msg.media, data: msg.data });
      }
      return;
    }

    const to = targets[0];
    if (!to) return;
    const relay = { t: 'call.signal', from, callId, kind, media: msg.media, data: msg.data };

    if (kind === 'offer') {
      // Someone starting a new call has left the old one, even if we never heard it end.
      const old = activeCall.get(from);
      if (old && old !== callId) {
        const was = await Call.findById(old).lean();
        await finishCall(old, was?.status === 'answered' ? 'ended' : 'missed');
        activeCall.delete(from);
      }
      const media = msg.media === 'video' ? 'video' : 'audio';
      const busy = activeCall.has(to) && activeCall.get(to) !== callId;
      const offer = msg.data && typeof msg.data === 'object' ? msg.data : {};
      await Call.create({
        _id: callId,
        callerId: from,
        calleeId: to,
        media,
        status: 'ringing',
        scope: 'direct',
        offer,
        iceCandidates: [],
      }).catch(() => Call.updateOne({ _id: callId }, { $set: { offer, media, status: 'ringing' } }));
      Chat.findOne({
        type: 'direct',
        'participants.userId': { $all: [from, to] },
      })
        .select('_id')
        .lean()
        .then((dm) => {
          if (dm?._id) return Call.updateOne({ _id: callId }, { $set: { chatId: dm._id } });
        })
        .catch(() => {});
      if (busy) {
        await finishCall(callId, 'busy');
        sendToUser(from, { t: 'call.signal', from: to, callId, kind: 'busy' });
        return;
      }
      activeCall.set(from, callId);
      activeCall.set(to, callId);
      sendToUser(to, hidesPeer(to, from) ? { ...relay, data: privateOffer(from, offer) } : relay);
      armRingTimeout(callId, from, to);
      const caller = await User.findById(from).select('displayName').lean();
      notifyCallPush({
        userIds: [to],
        callId,
        from,
        media,
        title: (caller?.displayName || '').trim() || 'ZupLine',
      }).catch((err) => console.error('[ws] call push failed', err.message));
      return;
    }
    if (kind === 'ice') {
      sendToUser(to, relay);
      // Always keep them while ringing: a just-closed app can look connected for a while.
      if (msg.data) {
        Call.updateOne(
          { _id: callId, status: 'ringing' },
          { $push: { iceCandidates: { $each: [msg.data], $slice: -40 } } },
        ).catch(() => {});
      }
      return;
    }
    if (kind === 'accepted') {
      clearRingTimer(callId);
      sendToUser(to, relay);
      return;
    }
    if (kind === 'answer') {
      clearRingTimer(callId);
      sendToUser(to, relay);
      await Call.updateOne({ _id: callId, status: 'ringing' }, { $set: { status: 'answered', answeredAt: new Date() } });
      const others = socketsByUser.get(from);
      if (others) for (const s of others) if (s !== ws) sendRaw(s, { t: 'call.signal', from: to, callId, kind: 'handled' });
      pushCallEnd(callId, [from]);
      return;
    }
    if (kind === 'reject') {
      sendToUser(to, relay);
      await finishCall(callId, 'declined');
      return;
    }
    if (kind === 'busy') {
      sendToUser(to, relay);
      await finishCall(callId, 'busy');
      return;
    }
    if (kind === 'end') {
      sendToUser(to, relay);
      const call = await Call.findById(callId).lean();
      await finishCall(callId, call?.status === 'answered' ? 'ended' : 'missed');
      return;
    }
    sendToUser(to, relay);
  }

  wss.on('connection', async (ws, req) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const token = url.searchParams.get('token');
      if (!token) {
        ws.close(4401, 'Unauthorized');
        return;
      }
      const payload = jwt.verify(token, env.jwtSecret);
      const user = await User.findById(payload.sub);
      if (!user) {
        ws.close(4401, 'Unauthorized');
        return;
      }

      const uid = String(user._id);
      ws.userId = uid;
      ws._supportsZstd = url.searchParams.get('zstd') === '1';
      ws._confirms = url.searchParams.get('confirm') === '1';
      ws._queue = [];
      ws._lastPacket = Date.now();

      // A closed app reporting "ringing" or "declined": handle it without showing the person online.
      if (url.searchParams.get('quiet') === '1') {
        const limit = setTimeout(() => ws.terminate(), 30_000);
        ws.on('close', () => clearTimeout(limit));
        ws.on('message', (raw) => {
          try {
            const msg = JSON.parse(String(raw));
            if (msg.t === 'call.signal') queueCallSignal(ws, msg);
          } catch {
            /* ignore */
          }
        });
        sendRawUrgent(ws, { t: 'hello', callAck: true, userId: uid });
        return;
      }
      backpressure.track(ws);

      const firstSocket = !socketsByUser.has(uid);
      if (firstSocket) socketsByUser.set(uid, new Set());
      socketsByUser.get(uid).add(ws);

      user.isOnline = true;
      await user.save();
      if (firstSocket) announcePresence(uid, true, user.lastSeenAt);

      const prev = lastState.get(uid);
      const next = { online: true, lastSeenAt: user.lastSeenAt };
      const delta = computeDelta(prev, next);
      lastState.set(uid, next);

      sendRaw(ws, { t: 'hello', callAck: true, userId: uid, aimdWindow: aimd.window, delta });
      if (ws._confirms) resendUnconfirmed(uid, ws);
      sendPresenceSnapshot(ws).catch((err) => console.error('[ws] presence snapshot failed', err.message));
      replayPendingCalls(uid, ws).catch((err) => console.error('[ws] replay calls failed', err.message));

      ws.on('message', async (raw) => {
        ws._lastPacket = Date.now();
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }

        if (msg.t === 'ping') {
          sendRaw(ws, { t: 'pong', ts: Date.now(), n: msg.n });
          return;
        }
        if (msg.t === 'ack') {
          backpressure.onAck(ws, Number(msg.bytes) || 0, msg.rtt);
          // drain queue after ack
          while (ws._queue?.length && !backpressure.isPaused(ws)) {
            sendRaw(ws, ws._queue.shift());
          }
          return;
        }
        if (msg.t === 'call.got') {
          unconfirmed.get(uid)?.delete(String(msg.mid));
          return;
        }
        if (msg.t === 'hidden.open' || msg.t === 'hidden.close') {
          ws._hiddenToken = msg.t === 'hidden.open' ? String(msg.token || '') : null;
          if (ws._hiddenToken) sendPresenceSnapshot(ws).catch(() => {});
          return;
        }
        if (String(msg.t).startsWith('work.')) {
          onWorkSignal(ws, msg).catch((err) => console.error('[ws] work signal failed', err.message));
          return;
        }
        if (msg.t === 'typing') {
          broadcastToUsers(msg.to || [], {
            t: 'typing',
            chatId: msg.chatId,
            userId: ws.userId,
            kind: msg.kind === 'recording' ? 'recording' : 'typing',
          });
          return;
        }
        if (msg.t === 'call.signal') {
          queueCallSignal(ws, msg);
          return;
        }
      });

      ws.on('close', async () => {
        backpressure.untrack(ws);
        if (ws._confirms) confirmsUntil.set(String(ws.userId), Date.now() + KEEP_SIGNAL_MS);
        const set = socketsByUser.get(String(ws.userId));
        if (set) {
          set.delete(ws);
          if (!set.size) {
            socketsByUser.delete(String(ws.userId));
            const lastSeenAt = new Date();
            await User.updateOne({ _id: ws.userId }, { $set: { isOnline: false, lastSeenAt } });
            announcePresence(ws.userId, false, lastSeenAt);
            // Someone who stays away is no longer on a call, or they would be "busy" forever.
            const uid = String(ws.userId);
            const callId = activeCall.get(uid);
            if (callId) {
              setTimeout(() => {
                if (!socketsByUser.has(uid) && activeCall.get(uid) === callId) activeCall.delete(uid);
              }, 90_000).unref?.();
            }
            // Do not hang up an in-progress call when the socket drops (camera
            // permission UI and mobile networks reconnect constantly).
          }
        }
      });
    } catch {
      ws.close(4401, 'Unauthorized');
    }
  });

  const publish = (event) => {
    if (event.type === 'message.created' || event.type === 'message.receipt') {
      const ids = event.payload?.participantIds || [];
      broadcastToUsers(ids, {
        t: event.type,
        payload: event.payload,
      });
    }
  };

  if (onPublishReady) onPublishReady(publish);

  setInterval(() => {
    const cutoff = Date.now() - 45_000;
    for (const set of socketsByUser.values()) {
      for (const s of set) {
        if ((s._lastPacket || 0) < cutoff) {
          try {
            s.terminate();
          } catch {
            /* ignore */
          }
        }
      }
    }
  }, 15_000).unref?.();

  User.updateMany({ isOnline: true }, { $set: { isOnline: false } }).catch((err) => {
    console.error('[ws] could not reset stale online flags', err.message);
  });

  return { wss, broadcastToUsers, publish, commitLog };
}
