import { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { User } from '../models/User.js';
import { Chat } from '../models/Chat.js';
import { Call } from '../models/Call.js';
import { setRealtimeSink } from '../services/realtime.js';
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
    const logged = JSON.parse(JSON.stringify(event || {}));
    const payload = logged.payload;
    if (payload && typeof payload === 'object') {
      if (payload.ciphertext) payload.ciphertext = '';
      if (payload.lastMessagePreviewCipher) payload.lastMessagePreviewCipher = '';
    }
    commitLog.append({ type: 'fanout', userIds, event: logged, at: Date.now() });
    const batch = aimd.window;
    let i = 0;
    for (const uid of userIds) {
      const set = socketsByUser.get(uid);
      if (!set) continue;
      for (const ws of set) {
        // time-slicing: yield every N sends
        if (i++ % batch === 0) {
          setImmediate(() => {});
        }
        sendRaw(ws, event);
      }
    }
  }

  setRealtimeSink({
    send: (userIds, event) => broadcastToUsers(userIds, event),
    isOnline: (uid) => socketsByUser.has(String(uid)),
  });

  /** Users who share a 1:1 chat with `userId` see their presence. */
  async function presenceAudience(userId) {
    const chats = await Chat.find({ type: 'direct', 'participants.userId': userId })
      .select('participants.userId')
      .lean();
    return chats.flatMap((c) => c.participants.map((p) => p.userId)).filter((id) => id !== userId);
  }

  async function announcePresence(userId, online, lastSeenAt) {
    try {
      const audience = await presenceAudience(userId);
      broadcastToUsers(audience, { t: 'presence', userId, online, lastSeenAt });
    } catch (err) {
      console.error('[ws] presence failed', err.message);
    }
  }

  // userId -> callId while ringing / in a call (busy detection)
  const activeCall = new Map();

  function sendToUser(userId, event) {
    const set = socketsByUser.get(userId);
    if (!set) return false;
    for (const s of set) sendRaw(s, event);
    return true;
  }

  async function finishCall(callId, status) {
    const call = await Call.findById(callId);
    if (!call || ['ended', 'missed', 'declined', 'busy'].includes(call.status)) return call;
    call.status = status;
    call.endedAt = new Date();
    await call.save();
    for (const uid of [call.callerId, call.calleeId]) {
      if (activeCall.get(uid) === callId) activeCall.delete(uid);
    }
    return call;
  }

  async function handleCallSignal(ws, msg) {
    const from = ws.userId;
    const to = String(msg.to || '');
    const callId = String(msg.callId || '');
    const kind = String(msg.kind || '');
    if (!to || !callId || !kind) return;
    const relay = { t: 'call.signal', from, callId, kind, media: msg.media, data: msg.data };

    if (kind === 'offer') {
      const media = msg.media === 'video' ? 'video' : 'audio';
      const busy = activeCall.has(to) && activeCall.get(to) !== callId;
      await Call.create({ _id: callId, callerId: from, calleeId: to, media, status: 'ringing' }).catch(() => {});
      if (busy) {
        await finishCall(callId, 'busy');
        sendToUser(from, { t: 'call.signal', from: to, callId, kind: 'busy' });
        return;
      }
      if (!socketsByUser.has(to)) {
        await finishCall(callId, 'missed');
        sendToUser(from, { t: 'call.signal', from: to, callId, kind: 'unavailable' });
        return;
      }
      activeCall.set(from, callId);
      activeCall.set(to, callId);
      sendToUser(to, relay);
      return;
    }
    if (kind === 'answer') {
      await Call.updateOne({ _id: callId, status: 'ringing' }, { $set: { status: 'answered', answeredAt: new Date() } });
      sendToUser(to, relay);
      // Stop ringing on the callee's other devices
      const others = socketsByUser.get(from);
      if (others) for (const s of others) if (s !== ws) sendRaw(s, { t: 'call.signal', from: to, callId, kind: 'handled' });
      return;
    }
    if (kind === 'reject') {
      await finishCall(callId, 'declined');
      sendToUser(to, relay);
      return;
    }
    if (kind === 'end') {
      const call = await Call.findById(callId).lean();
      await finishCall(callId, call?.status === 'answered' ? 'ended' : 'missed');
      sendToUser(to, relay);
      return;
    }
    // ice, ringing, media toggles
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

      ws.userId = user._id;
      ws._supportsZstd = url.searchParams.get('zstd') === '1';
      ws._queue = [];
      backpressure.track(ws);

      const firstSocket = !socketsByUser.has(user._id);
      if (firstSocket) socketsByUser.set(user._id, new Set());
      socketsByUser.get(user._id).add(ws);

      user.isOnline = true;
      user.lastSeenAt = new Date();
      await user.save();
      if (firstSocket) announcePresence(user._id, true, user.lastSeenAt);

      const prev = lastState.get(user._id);
      const next = { online: true, lastSeenAt: user.lastSeenAt };
      const delta = computeDelta(prev, next);
      lastState.set(user._id, next);

      sendRaw(ws, { t: 'hello', userId: user._id, aimdWindow: aimd.window, delta });

      ws.on('message', async (raw) => {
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
          handleCallSignal(ws, msg).catch((err) => console.error('[ws] call signal failed', err.message));
          return;
        }
      });

      ws.on('close', async () => {
        backpressure.untrack(ws);
        const set = socketsByUser.get(ws.userId);
        if (set) {
          set.delete(ws);
          if (!set.size) {
            socketsByUser.delete(ws.userId);
            const lastSeenAt = new Date();
            await User.updateOne({ _id: ws.userId }, { $set: { isOnline: false, lastSeenAt } });
            announcePresence(ws.userId, false, lastSeenAt);
            const callId = activeCall.get(ws.userId);
            if (callId) {
              const call = await finishCall(callId, 'ended');
              if (call) {
                const peer = call.callerId === ws.userId ? call.calleeId : call.callerId;
                sendToUser(peer, { t: 'call.signal', from: ws.userId, callId, kind: 'end' });
              }
            }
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

  return { wss, broadcastToUsers, publish, commitLog };
}
