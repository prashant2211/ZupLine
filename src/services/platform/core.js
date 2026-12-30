import crypto from 'crypto';
import { env } from '../../config/env.js';
import { DevApp, Token, Usage } from '../../models/Platform.js';
import { decryptAesGcm, encryptAesGcm, keyFromSecret, sha256 } from '../encryption/cryptoService.js';
import { isDuplicate } from '../social/posts.js';

const key = env.keyVaultSecret.length >= 32 ? keyFromSecret(env.keyVaultSecret, 'zupline-platform-v1') : null;
export const isPlatformReady = () => Boolean(key);

export const seal = (value) => encryptAesGcm(value, key);
export const unseal = (value) => decryptAesGcm(value, key);
export const hashOf = (value) => sha256(String(value));
export const same = (a, b) => {
  const [x, y] = [Buffer.from(sha256(String(a))), Buffer.from(sha256(String(b)))];
  return crypto.timingSafeEqual(x, y);
};
export const secretText = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const hex = (bytes) => crypto.randomBytes(bytes).toString('hex');
/** 15 digits, the shape other platforms use. Below 2^53, so every language can hold it. */
export const newNumber = () => `1${crypto.randomInt(0, 1e7).toString().padStart(7, '0')}${crypto.randomInt(0, 1e7).toString().padStart(7, '0')}`;

/** Creates a row under a new number, again if the number is taken. */
export async function createNumbered(Model, fields) {
  for (;;) {
    try {
      return (await Model.create({ _id: newNumber(), ...fields })).toObject();
    } catch (err) {
      if (!isDuplicate(err) || !err.keyPattern?._id) throw err;
    }
  }
}

// ---------------------------------------------------------------- permissions

/** `open` ones need no review. The rest work for people of the app until a review is approved. */
export const SOCIAL_SCOPES = {
  basic: { title: 'See your Social profile and posts', open: true },
  content_publish: { title: 'Post photos, reels and albums for you' },
  manage_comments: { title: 'Read, answer and remove comments on your posts' },
  insights: { title: 'See the numbers of your posts and profile' },
};
/** The names Instagram and Facebook use lead to the same permissions. */
const ALIASES = { public_profile: 'basic' };
for (const s of Object.keys(SOCIAL_SCOPES)) for (const p of ['instagram_', 'instagram_business_', 'zupline_social_']) ALIASES[p + s] = s;
ALIASES.instagram_manage_insights = 'insights';
ALIASES.instagram_business_manage_insights = 'insights';
export const socialScopes = (value) => [...new Set(String(value || '').split(/[\s,]+/).filter(Boolean).map((s) => ALIASES[s] || s))];

export const WORK_SCOPES = {
  'chat:write': 'Send messages where the app is a member',
  'chat:write.public': 'Send messages in public channels without joining',
  'channels:read': 'See the list of public channels',
  'channels:join': 'Join public channels',
  'channels:history': 'Read messages in public channels it is in',
  'groups:history': 'Read messages in private channels and groups it is in',
  'im:history': 'Read messages people send to the app',
  'im:write': 'Start a private chat with people',
  'users:read': 'See the names and job titles of people',
  'reactions:read': 'See reactions',
  'reactions:write': 'Add reactions',
  'app_mentions:read': 'See messages that mention the app',
  commands: 'Add commands such as /ticket',
  'incoming-webhook': 'Post to one channel you choose',
};
export const CHAT_SCOPES = ['business_messaging', 'business_management'];

// ---------------------------------------------------------------- tokens

export async function makeToken(fields, { prefix, keep = false } = {}) {
  const token = `${prefix}${secretText(36)}`;
  await Token.create({ _id: hashOf(token), tail: token.slice(-4), ...(keep ? { sealed: seal(token) } : {}), ...fields });
  return token;
}

export function tokenOf(req) {
  const head = /^Bearer\s+(\S+)/i.exec(req.get('authorization') || '')?.[1];
  const other = head || req.query.access_token || req.body?.access_token || req.body?.token;
  return typeof other === 'string' && other.length <= 300 ? other : '';
}

/** The token and its app, or null. A blocked app or an ended token is the same as none. */
export async function readToken(token) {
  if (!token) return null;
  const row = await Token.findById(hashOf(token)).lean();
  if (!row || (row.expiresAt && row.expiresAt < new Date())) return null;
  const app = await DevApp.findById(row.appId).lean();
  if (!app || app.blocked) return null;
  if (!row.usedAt || Date.now() - row.usedAt > 600_000) Token.updateOne({ _id: row._id }, { $set: { usedAt: new Date() } }).catch(() => {});
  return { ...row, app };
}

/** `app id|app secret`, for calls an app makes for itself. */
export async function readAppToken(token) {
  const [id, secret] = String(token).split('|');
  return secret ? appWithSecret(id, secret) : null;
}
export async function appWithSecret(id, secret) {
  const app = typeof id === 'string' && typeof secret === 'string' && secret ? await DevApp.findById(id).lean() : null;
  return app && !app.blocked && same(unseal(app.secret), secret) ? app : null;
}

export const roleIn = (app, userId) => (app.ownerId === userId ? 'owner' : app.people?.find((p) => p.userId === userId && p.accepted)?.role || null);

// ---------------------------------------------------------------- limits and numbers

/** A bucket for each key: `burst` at once, then `perSec`. */
export function limiter(perSec, burst) {
  const rows = new Map();
  setInterval(() => {
    for (const [k, r] of rows) if (Date.now() - r.at > 3_600_000) rows.delete(k);
  }, 600_000).unref();
  return (id) => {
    const now = Date.now();
    const r = rows.get(id) || { left: burst, at: now };
    r.left = Math.min(burst, r.left + ((now - r.at) / 1000) * perSec);
    r.at = now;
    rows.set(id, r);
    if (r.left < 1) return false;
    r.left -= 1;
    return true;
  };
}

const today = () => new Date().toISOString().slice(0, 10);
let counted = new Map();
export function countUse(appId, field, n = 1) {
  if (!appId) return;
  const row = counted.get(appId) || {};
  row[field] = (row[field] || 0) + n;
  counted.set(appId, row);
}
setInterval(() => {
  const now = counted;
  counted = new Map();
  for (const [appId, inc] of now) Usage.updateOne({ _id: `${appId}:${today()}` }, { $inc: inc, $setOnInsert: { appId, day: today() } }, { upsert: true }).catch((err) => console.error('[platform] usage', err.message));
}, 5000).unref();
