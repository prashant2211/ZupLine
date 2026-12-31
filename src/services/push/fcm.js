import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { User } from '../../models/User.js';
import { Chat } from '../../models/Chat.js';
import { hidesPeer, isHidden, PRIVATE_CALL_NAME } from '../hidden.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let ready = false;
let messaging = null;

function loadServiceAccount() {
  const fileEnv = process.env.FIREBASE_SERVICE_ACCOUNT_FILE;
  const candidates = [
    fileEnv,
    path.resolve(__dirname, '../../../firebase-service-account.json'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (err) {
      console.error('[push] could not read', p, err.message);
    }
  }
  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;
  if (b64) {
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  }
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;
  raw = raw.trim();
  if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) {
    raw = raw.slice(1, -1);
  }
  try {
    return JSON.parse(raw);
  } catch {
    const fixed = raw.replace(/("private_key"\s*:\s*")([\s\S]*?)("\s*,)/, (_, a, key, c) => {
      return `${a}${key.replace(/\r?\n/g, '\\n')}${c}`;
    });
    return JSON.parse(fixed);
  }
}

export function isPushReady() {
  return ready && Boolean(messaging);
}

export function initPush() {
  if (ready && messaging) return true;

  try {
    const cred = loadServiceAccount();

    if (!cred?.client_email || !cred?.private_key) {
      console.warn('[push] Firebase service account missing');
      return false;
    }

    const existingApp = getApps().find(
      (app) => app.name === '[DEFAULT]'
    );

    const app =
      existingApp ||
      initializeApp({
        credential: cert(cred),
      });

    messaging = getMessaging(app);

    ready = true;

    console.log(
      '[push] FCM ready project:',
      cred.project_id || ''
    );

    return true;

  } catch (err) {
    ready = false;
    messaging = null;

    console.error(
      '[push] init failed:',
      err.message || err
    );

    return false;
  }
}

function clipPreview(text, contentType) {
  const t = String(text || '')
    .replace(/[\u0000-\u001F]+/g, ' ')
    .trim();
  if (t) return t.slice(0, 180);
  switch (contentType) {
    case 'image':
      return 'Photo';
    case 'video':
      return 'Video';
    case 'voice':
    case 'audio':
      return 'Voice message';
    case 'document':
      return 'Document';
    case 'location':
      return 'Location';
    case 'contact':
      return 'Contact';
    case 'poll':
      return 'Poll';
    default:
      return 'New message';
  }
}

async function tokensForUsers(userIds) {
  const users = await User.find({ _id: { $in: userIds } }).select('devices').lean();
  const tokens = [];
  for (const u of users) {
    for (const d of u.devices || []) {
      const t = d.pushToken?.toString();
      if (t) tokens.push(t);
    }
  }
  return [...new Set(tokens)];
}

async function sendData(tokens, data, { ttlMs = 86_400_000, channelId = 'zupline_messages' } = {}) {
  if (!messaging && !initPush()) return;
  const unique = tokens.filter(Boolean);
  if (!unique.length) return;
  const payload = {};
  for (const [k, v] of Object.entries(data)) {
    if (v == null) continue;
    payload[k] = String(v);
  }
  const title = payload.title || 'ZupLine';
  const body = payload.body || 'New message';
  const isCall = payload.type === 'call';
  const stale = [];
  for (let i = 0; i < unique.length; i += 500) {
    const batch = unique.slice(i, i + 500);
    try {
      const res = await messaging.sendEachForMulticast({
        tokens: batch,
        data: payload,
        // Calls: system banner so the phone rings if Dart is dead.
        // Messages: data-only — one local shade with text + Reply (no second FCM tray item).
        ...(isCall
          ? {
              notification: { title, body },
              android: {
                priority: 'high',
                ttl: ttlMs,
                notification: {
                  channelId: 'zupline_calls',
                  sound: 'default',
                  defaultVibrateTimings: true,
                  visibility: 'public',
                  priority: 'high',
                },
              },
            }
          : {
              android: { priority: 'high', ttl: ttlMs },
            }),
        apns: {
          headers: { 'apns-priority': isCall ? '10' : '5' },
          payload: {
            aps: isCall
              ? { sound: 'default', badge: 1, alert: { title, body } }
              : { 'content-available': 1, sound: 'default', badge: 1 },
          },
        },
      });
      console.log('[push] sent', res.successCount, 'fail', res.failureCount, payload.type, payload.chatId || payload.callId || '');
      res.responses.forEach((r, idx) => {
        if (r.success) return;
        console.warn('[push] token fail', r.error?.code || r.error?.message);
        const code = r.error?.code || '';
        if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token')) {
          stale.push(batch[idx]);
        }
      });
    } catch (err) {
      console.error('[push] send failed:', err.message || err);
    }
  }
  await dropTokens(stale);
}

export async function notifyMessagePush(payload) {
  if (!payload || payload.contentType === 'system') return;
  const chatId = String(payload.chatId || '');
  const senderId = String(payload.senderId || '');
  if (!chatId || !senderId) return;

  const chat = await Chat.findById(chatId).lean();
  if (!chat) return;

  const recipients = (payload.participantIds || chat.participants.map((p) => p.userId))
    .map(String)
    .filter((id) => id && id !== senderId);
  if (!recipients.length) return;

  const muted = new Set(
    (chat.participants || [])
      .filter((p) => p.mutedUntil && new Date(p.mutedUntil) > new Date())
      .map((p) => String(p.userId)),
  );
  const targets = recipients.filter((id) => !muted.has(id) && !isHidden(id, chatId));
  if (!targets.length) return;

  const sender = await User.findById(senderId).select('displayName identityPublicKey identityPublicKeys').lean();
  const senderName = (sender?.displayName || '').trim();
  const isGroup = chat.type === 'group';
  const title = isGroup ? (chat.title || 'Group') : senderName || 'ZupLine';
  const contentType = payload.contentType || 'text';
  const preview = clipPreview(payload.notifyPreview, contentType);
  const tokens = await tokensForUsers(targets);
  if (!tokens.length) {
    console.warn('[push] no tokens for', targets.length, 'recipients chat', chatId);
    return;
  }
  const senderPub = String(sender?.identityPublicKey || (sender?.identityPublicKeys || [])[0] || '');
  // FCM rejects data over 4 KB. A cut ciphertext cannot be decrypted, so send all or nothing.
  const cipher = String(payload.ciphertext || '');
  await sendData(tokens, {
    type: 'message',
    chatId,
    title,
    body: preview,
    preview,
    senderName: senderName || title,
    contentType,
    senderId,
    senderPub,
    cipher: cipher.length <= 2400 ? cipher : '',
    isGroup: isGroup ? '1' : '0',
  });
}

export async function notifyCallPush({ userIds, callId, from, media, title, chatId }) {
  const all = [...new Set((userIds || []).map(String).filter((id) => id && id !== String(from)))];
  if (!all.length || !callId) return;
  // A group call shows the group, not the person, so only direct calls are private.
  const secret = chatId ? [] : all.filter((id) => hidesPeer(id, from));
  const send = (targets, name, extra) => pushCall({ targets, callId, from, media, title: name, chatId, extra });
  await Promise.all([
    send(all.filter((id) => !secret.includes(id)), title),
    send(secret, PRIVATE_CALL_NAME, { private: '1' }),
  ]);
}

async function pushCall({ targets, callId, from, media, title, chatId, extra = {} }) {
  if (!targets.length) return;
  const tokens = await tokensForUsers(targets);
  if (!tokens.length) {
    console.warn('[push] no call tokens for', targets.length, 'call', callId);
    return;
  }
  const video = media === 'video';
  await sendData(
    tokens,
    {
      type: 'call',
      callId: String(callId),
      // Not "from": Firebase reserves that name and refuses the whole push.
      callerId: String(from || ''),
      media: video ? 'video' : 'audio',
      title: title || (video ? 'Incoming video call' : 'Incoming voice call'),
      body: video ? 'Incoming video call' : 'Incoming voice call',
      chatId: chatId || '',
      ...extra,
    },
    { ttlMs: 45_000, channelId: 'zupline_calls' },
  );
}

/** Likes, comments and follows. Carries no post content, only who did what. */
export async function notifySocialPush(userId, { title, body }) {
  await sendData(await tokensForUsers([String(userId)]), { type: 'social', title, body }, { channelId: 'zupline_social' });
}

/**
 * Work is behind its own PIN, so these never carry what was written, only who and where.
 * `ring` is a call in Work: it is shown at once and is useless a minute later.
 */
export async function notifyWorkPush(userIds, { title, body, companyId, roomId, meetingId, ring }) {
  const tokens = await tokensForUsers([...new Set(userIds.map(String))]);
  await sendData(tokens, { type: ring ? 'work_ring' : 'work', title, body, companyId, roomId, meetingId }, ring ? { ttlMs: 45_000 } : {});
}

/** Stops a closed phone ringing once the call is over or was answered on another device. */
export async function notifyCallEndPush({ userIds, callId }) {
  const targets = [...new Set((userIds || []).map(String).filter(Boolean))];
  if (!targets.length || !callId) return;
  await sendData(await tokensForUsers(targets), { type: 'call_end', callId: String(callId) }, { ttlMs: 60_000 });
}

async function dropTokens(tokens) {
  if (!tokens.length) return;
  await User.updateMany(
    { 'devices.pushToken': { $in: tokens } },
    { $unset: { 'devices.$[el].pushToken': 1 } },
    { arrayFilters: [{ 'el.pushToken': { $in: tokens } }] },
  );
}
