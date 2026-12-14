import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { User } from '../../models/User.js';
import { Chat } from '../../models/Chat.js';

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

export async function notifyMessagePush(payload) {
  if (!messaging && !initPush()) return;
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
  for (const u of users) {
    for (const d of u.devices || []) {
      const t = d.pushToken?.toString();
      if (t) tokens.push(t);
    }
  }
  const unique = [...new Set(tokens)];
  if (!unique.length) {
    console.warn('[push] no tokens for', targets.length, 'recipients chat', chatId);
    return;
  }

  try {
    const res = await messaging.sendEachForMulticast({
      tokens: unique,
      notification: { title, body },
      data: { chatId, type: 'message', title, body },
      android: {
        priority: 'high',
        ttl: 86400000,
        notification: {
          channelId: 'zupline_messages',
          sound: 'default',
          defaultVibrateTimings: true,
          notificationCount: 1,
          visibility: 'public',
          priority: 'high',
        },
      },
      apns: { payload: { aps: { sound: 'default', badge: 1 } } },
    });
    console.log('[push] sent', res.successCount, 'fail', res.failureCount, 'chat', chatId);
    const stale = [];
    res.responses.forEach((r, i) => {
      if (r.success) return;
      console.warn('[push] token fail', r.error?.code || r.error?.message);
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
