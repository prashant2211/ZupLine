import crypto from 'crypto';
import { Router } from 'express';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { ChatKeyRing, ChatKeys, ChatVault, ChatVaultArchive } from '../models/ChatVault.js';
import { decryptAesGcm, encryptAesGcm, keyFromSecret } from '../services/encryption/cryptoService.js';

/**
 * Chat keys that survive an uninstall. `/keys` gives them back to whoever is logged in to
 * the account, so login is what protects them. The other routes are the older PIN-sealed
 * copy, kept so accounts that only have that one can still be opened.
 */
const FREE_TRIES = 5;
const FIRST_LOCK_MS = 15 * 60_000;
const MAX_LOCK_MS = 24 * 3_600_000;
const MAX_RESETS_PER_DAY = 3;

const secretKey = env.keyVaultSecret.length >= 32 ? keyFromSecret(env.keyVaultSecret, 'zupline-chat-vault-v1') : null;
const keysKey = secretKey ? keyFromSecret(env.keyVaultSecret, 'zupline-chat-keys-v2') : null;
const mac = (label, value) => crypto.createHmac('sha256', secretKey).update(`${label}:${value}`).digest('hex');
const secretId = secretKey ? mac('id', '').slice(0, 16) : '';

export const isVaultReady = () => Boolean(secretKey);

const sameHex = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const handle = (fn) => (req, res, next) => fn(req, res).catch(next);

const router = Router();
router.use(requireAuth, rateLimitMiddleware);
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!secretKey) return res.status(503).json({ error: 'Chat key storage is not set up on the server yet' });
  return next();
});

router.get('/keys', handle(async (req, res) => {
  const _id = String(req.user._id);
  const row = await ChatKeys.findById(_id).lean();
  if (!row) return res.json({ exists: false, oldPin: Boolean(await ChatVault.exists({ _id })) });
  const { userId, priv, master } = JSON.parse(decryptAesGcm(row.sealed, keysKey).toString('utf8'));
  if (userId !== _id) throw new Error('Chat keys belong to another account');
  return res.json({ exists: true, publicKey: row.publicKey, priv, master });
}));

/** The first copy wins and is never replaced, so a phone cannot lock out older messages. */
router.put('/keys', handle(async (req, res) => {
  const { publicKey, priv, master, reset } = req.body || {};
  if (![publicKey, priv, master].every((v) => isText(v, 256))) {
    return res.status(400).json({ error: 'Invalid chat key data' });
  }
  const _id = String(req.user._id);
  const saved = await ChatKeys.findById(_id).lean();
  if (saved) return res.status(saved.publicKey === publicKey ? 200 : 409).json({ ok: saved.publicKey === publicKey });

  const old = await ChatVault.findById(_id).lean();
  if (old && reset !== true) {
    const owner = crypto.createHash('sha256').update(Buffer.from(master, 'base64')).update('zupline/vault/owner/v1').digest('base64');
    if (!sameHex(old.ownerHash, mac('owner', owner))) return res.status(409).json({ error: 'Older chat keys exist', oldPin: true });
  }
  const sealed = encryptAesGcm(JSON.stringify({ userId: _id, priv, master }), keysKey);
  try {
    await ChatKeys.create({ _id, publicKey, sealed });
  } catch (err) {
    if (err?.code !== 11000) throw err;
    return res.status(409).json({ error: 'Chat keys were just saved by another phone' });
  }
  return res.status(201).json({ ok: true });
}));

router.get('/', handle(async (req, res) => {
  const v = await ChatVault.findById(String(req.user._id)).lean();
  if (!v) return res.json({ exists: false });
  return res.json({ exists: true, publicKey: v.publicKey, salt: v.salt, rounds: v.rounds });
}));

router.put('/', handle(async (req, res) => {
  const { publicKey, salt, rounds, blob, share, proof, owner, reset } = req.body || {};
  if (![publicKey, salt, share, proof, owner].every((v) => isText(v, 256)) || !isText(blob, 8192)) {
    return res.status(400).json({ error: 'Invalid chat key data' });
  }
  if (!Number.isInteger(rounds) || rounds < 10_000 || rounds > 5_000_000) {
    return res.status(400).json({ error: 'Invalid rounds' });
  }
  const userId = String(req.user._id);
  const next = {
    userId,
    publicKey,
    salt,
    rounds,
    blob,
    share: encryptAesGcm(share, secretKey),
    proofHash: mac('proof', proof),
    ownerHash: mac('owner', owner),
    secretId,
    fails: 0,
    lockedUntil: null,
  };

  const current = await ChatVault.findById(userId).lean();
  if (!current) {
    try {
      await ChatVault.create({ _id: userId, ...next });
      return res.status(201).json({ ok: true });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      return res.status(409).json({ error: 'This account already has a chat PIN' });
    }
  }

  // Only a phone that already holds the keys may replace them quietly.
  if (!sameHex(current.ownerHash, next.ownerHash)) {
    if (reset !== true) return res.status(409).json({ error: 'This account already has a chat PIN' });
    const since = new Date(Date.now() - 24 * 3_600_000);
    if ((await ChatVaultArchive.countDocuments({ userId, createdAt: { $gt: since } })) >= MAX_RESETS_PER_DAY) {
      return res.status(429).json({ error: 'Too many resets today. Try again tomorrow.' });
    }
    const { _id, createdAt, updatedAt, __v, ...old } = current;
    await ChatVaultArchive.create(old);
  }
  await ChatVault.updateOne({ _id: userId }, { $set: next });
  return res.json({ ok: true });
}));

router.post('/open', handle(async (req, res) => {
  const proof = req.body?.proof;
  if (!isText(proof, 256)) return res.status(400).json({ error: 'proof required' });
  const _id = String(req.user._id);
  const now = new Date();

  // Count the try before checking it, so parallel guesses cannot slip past the limit.
  const v = await ChatVault.findOneAndUpdate(
    { _id, $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] },
    [
      { $set: { fails: { $add: ['$fails', 1] } } },
      {
        $set: {
          lockedUntil: {
            $cond: [
              { $gte: ['$fails', FREE_TRIES] },
              {
                $add: [
                  now,
                  {
                    $min: [
                      MAX_LOCK_MS,
                      { $multiply: [FIRST_LOCK_MS, { $pow: [2, { $min: [10, { $subtract: ['$fails', FREE_TRIES] }] }] }] },
                    ],
                  },
                ],
              },
              null,
            ],
          },
        },
      },
    ],
    { new: true },
  ).lean();

  if (!v) {
    const locked = await ChatVault.findById(_id).select('lockedUntil').lean();
    if (!locked) return res.status(404).json({ error: 'No chat PIN on this account' });
    const mins = Math.max(1, Math.ceil((new Date(locked.lockedUntil) - now) / 60_000));
    return res.status(429).json({ error: `Too many wrong PINs. Try again in ${waitText(mins)}.` });
  }
  const undoTry = () => ChatVault.updateOne({ _id }, { $set: { fails: 0, lockedUntil: null } });

  if (v.secretId !== secretId) {
    await undoTry();
    console.error('[vault] KEY_VAULT_SECRET is not the one that sealed this vault');
    return res.status(503).json({ error: 'The server cannot open saved chat keys right now' });
  }
  if (!sameHex(mac('proof', proof), v.proofHash)) {
    const left = FREE_TRIES - v.fails;
    if (left > 0) return res.status(403).json({ error: `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.` });
    const mins = Math.ceil((new Date(v.lockedUntil) - now) / 60_000);
    return res.status(429).json({ error: `Too many wrong PINs. Try again in ${waitText(mins)}.` });
  }
  await undoTry();
  return res.json({ blob: v.blob, share: decryptAesGcm(v.share, secretKey).toString('utf8') });
}));

function waitText(mins) {
  return mins < 60 ? `${mins} min` : `${Math.ceil(mins / 60)} h`;
}

router.get('/rings', handle(async (req, res) => {
  const rows = await ChatKeyRing.find({ userId: String(req.user._id) }).select('chatId blob').lean();
  return res.json({ rings: rows.map((r) => ({ chatId: r.chatId, blob: r.blob })) });
}));

router.post('/rings', handle(async (req, res) => {
  const rings = req.body?.rings;
  if (!Array.isArray(rings) || rings.length > 100 || !rings.every((r) => isText(r?.chatId, 64) && isText(r?.blob, 16_384))) {
    return res.status(400).json({ error: 'Invalid rings' });
  }
  const userId = String(req.user._id);
  if (rings.length) {
    await ChatKeyRing.bulkWrite(
      rings.map(({ chatId, blob }) => ({
        updateOne: {
          filter: { _id: `${userId}:${chatId}` },
          update: { $set: { userId, chatId, blob } },
          upsert: true,
        },
      })),
    );
  }
  return res.json({ ok: true });
}));

export default router;
