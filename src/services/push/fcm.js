import admin from 'firebase-admin';
import { User } from '../../models/User.js';
import { Chat } from '../../models/Chat.js';
import { isUserOnline } from '../realtime.js';

let ready = false;

export function initPush() {
  if (ready) return ready;
  try {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_B64
      ? Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_B64, 'base64').toString('utf8')
      : process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) {
      console.warn('[push] FIREBASE_SERVICE_ACCOUNT not set — closed-app alerts need FCM');
      return false;
    }
    const cred = JSON.parse(raw);
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(cred) });
    }
    ready = true;
    console.log('[push] FCM ready');
    return true;
  } catch (err) {
    console.error('[push] init failed:', err.message || err);
    return false;
  }
}

export async function notifyMessagePush(payload) {
  if (!ready && !initPush()) return;
  if (!payload || payload.contentType === 'system') return;
  const chatId = String(payload.chatId || '');
  const senderId = String(payload.senderId || '');
  if (!chatId || !senderId) return;

  const chat = await Chat.findById(chatId).lean();
  if (!chat) return;

  const recipients = (payload.participantIds || chat.participants.map((p) => p.userId))
    .map(String)
    .filter((id) => id && id !== senderId && !isUserOnline(id));
  if (!recipients.length) return;

  const muted = new Set(
    (chat.participants || [])
      .filter((p) => p.mutedUntil && new Date(p.mutedUntil) > new Date())
      .map((p) => String(p.userId)),
  );
  const targets = recipients.filter((id) => !muted.has(id));
  if (!targets.length) return;

  const [sender, users] = await Promise.all([
    User.findById(senderId).select('displayName').lean(),
    User.find({ _id: { $in: targets } }).select('devices displayName').lean(),
  ]);
  const senderName = (sender?.displayName || '').trim();
  const isGroup = chat.type === 'group';
  const title = isGroup ? (chat.title || 'Group') : senderName || 'ZupLine';
  const body = isGroup && senderName ? `${senderName}: New message` : 'New message';

  const tokens = [];
  const byToken = new Map();
  for (const u of users) {
    for (const d of u.devices || []) {
      const t = d.pushToken?.toString();
      if (!t) continue;
      tokens.push(t);
      byToken.set(t, { userId: String(u._id), deviceId: d.deviceId });
    }
  }
  if (!tokens.length) return;

  const unique = [...new Set(tokens)];
  try {
    const res = await admin.messaging().sendEachForMulticast({
      tokens: unique,
      notification: { title, body },
      data: {
        chatId,
        type: 'message',
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'zupline_messages',
          defaultSound: true,
          defaultVibrateTimings: true,
        },
      },
      apns: { payload: { aps: { sound: 'default', badge: 1 } } },
    });
    const stale = [];
    res.responses.forEach((r, i) => {
      if (r.success) return;
      const code = r.error?.code || '';
      if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token')) {
        stale.push(unique[i]);
      }
    });
    await dropTokens(stale);
  } catch (err) {
    console.error('[push] send failed:', err.message || err);
  }
}

async function dropTokens(tokens) {
  if (!tokens.length) return;
  await User.updateMany(
    { 'devices.pushToken': { $in: tokens } },
    { $unset: { 'devices.$[el].pushToken': 1 } },
    { arrayFilters: [{ 'el.pushToken': { $in: tokens } }] },
  );
}
