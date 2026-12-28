import { Router } from 'express';
import { Otp } from '../models/Otp.js';
import { User } from '../models/User.js';
import { env } from '../config/env.js';
import { randomOtp, sha256, hashPin, verifyPin } from '../services/encryption/cryptoService.js';
import { getSnowflake } from '../services/ids/snowflake.js';
import { keyedPartition } from '../services/hashing/consistentHash.js';
import { signToken, requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { deleteMedia, listKeys } from '../services/media/s3.js';
import { rememberIdentityKey } from '../services/userView.js';

const router = Router();
const PARTITIONS = 64;

/** Min/max national number digits (after stripping non-digits). */
const PHONE_MIN_DIGITS = 8;
const PHONE_MAX_DIGITS = 15;

async function issueSession({ phone, countryCode, deviceId, platform, identityPublicKey }) {
  const normalized = String(phone).replace(/\D/g, '');
  // Unique index is on phone only — look up without country so re-login works.
  let user = await User.findOne({ phone: normalized });
  const snowflake = getSnowflake(env);
  if (!user) {
    const id = snowflake.nextId();
    try {
      user = await User.create({
        _id: id,
        phone: normalized,
        countryCode: String(countryCode),
        displayName: '',
        identityPublicKey: identityPublicKey || '',
        tenantPartition: keyedPartition(`${countryCode}:${normalized}`, PARTITIONS),
        devices: deviceId
          ? [{ deviceId, platform: platform || 'unknown', publicKey: identityPublicKey, lastSeenAt: new Date() }]
          : [],
      });
    } catch (err) {
      if (err?.code === 11000) {
        user = await User.findOne({ phone: normalized });
      } else {
        throw err;
      }
    }
  }
  if (user) {
    if (countryCode) user.countryCode = String(countryCode);
    rememberIdentityKey(user, identityPublicKey);
    if (deviceId) {
      const existing = user.devices.find((d) => d.deviceId === deviceId);
      if (existing) {
        existing.lastSeenAt = new Date();
        existing.platform = platform || existing.platform;
        if (identityPublicKey && !existing.publicKey) existing.publicKey = identityPublicKey;
        else if (identityPublicKey) existing.publicKey = identityPublicKey;
      } else {
        user.devices.push({
          deviceId,
          platform: platform || 'unknown',
          publicKey: identityPublicKey,
          lastSeenAt: new Date(),
        });
      }
    }
    user.lastSeenAt = new Date();
    await user.save();
  }

  const token = signToken(user);
  return {
    token,
    user: {
      id: user._id,
      phone: user.phone,
      countryCode: user.countryCode,
      displayName: user.displayName,
      about: user.about,
      avatarKey: user.avatarKey || null,
      biometricEnabled: user.biometricEnabled,
      hasPin: Boolean(user.pinHash),
      identityPublicKey: user.identityPublicKey,
      partition: user.tenantPartition,
      lastSeenPrivacy: user.lastSeenPrivacy || 'everyone',
      onlinePrivacy: user.onlinePrivacy || 'same',
    },
    isNew: !user.displayName,
  };
}

/**
 * Testing login — no SMS/OTP. Only checks phone digit count.
 * Guarded by OTP_DEV_MODE so it stays off in real production if you flip that flag.
 */
router.post('/dev-login', rateLimitMiddleware, async (req, res) => {
  try {
    if (!env.otpDevMode) {
      return res.status(403).json({ error: 'Dev login disabled' });
    }
    const { phone, countryCode, deviceId, platform, identityPublicKey } = req.body || {};
    if (!phone || !countryCode) {
      return res.status(400).json({ error: 'phone and countryCode required' });
    }
    const normalized = String(phone).replace(/\D/g, '');
    if (normalized.length < PHONE_MIN_DIGITS || normalized.length > PHONE_MAX_DIGITS) {
      return res.status(400).json({
        error: `Phone must be ${PHONE_MIN_DIGITS}–${PHONE_MAX_DIGITS} digits`,
      });
    }
    const session = await issueSession({
      phone: normalized,
      countryCode,
      deviceId,
      platform,
      identityPublicKey,
    });
    return res.json(session);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/otp/request', rateLimitMiddleware, async (req, res) => {
  try {
    const { phone, countryCode } = req.body || {};
    if (!phone || !countryCode) {
      return res.status(400).json({ error: 'phone and countryCode required' });
    }
    const normalized = String(phone).replace(/\D/g, '');
    const code = randomOtp(6);
    const expiresAt = new Date(Date.now() + 5 * 60_000);
    await Otp.deleteMany({ phone: normalized, countryCode });
    await Otp.create({
      phone: normalized,
      countryCode: String(countryCode),
      codeHash: sha256(code),
      expiresAt,
    });

    const payload = { ok: true, expiresInSec: 300 };
    if (env.otpDevMode) payload.devOtp = code; // SMS gateway placeholder
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/otp/verify', rateLimitMiddleware, async (req, res) => {
  try {
    const { phone, countryCode, otp, deviceId, platform, identityPublicKey } = req.body || {};
    if (!phone || !countryCode || !otp) {
      return res.status(400).json({ error: 'phone, countryCode, otp required' });
    }
    const normalized = String(phone).replace(/\D/g, '');
    const record = await Otp.findOne({ phone: normalized, countryCode: String(countryCode) });
    if (!record || record.expiresAt < new Date()) {
      return res.status(400).json({ error: 'OTP expired' });
    }
    if (record.attempts >= 5) return res.status(429).json({ error: 'Too many attempts' });
    if (record.codeHash !== sha256(String(otp))) {
      record.attempts += 1;
      await record.save();
      return res.status(400).json({ error: 'Invalid OTP' });
    }
    await Otp.deleteMany({ phone: normalized, countryCode: String(countryCode) });

    const session = await issueSession({
      phone: normalized,
      countryCode,
      deviceId,
      platform,
      identityPublicKey,
    });
    return res.json(session);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/pin/set', requireAuth, rateLimitMiddleware, async (req, res) => {
  try {
    const { pin } = req.body || {};
    if (!/^\d{6}$/.test(String(pin || ''))) {
      return res.status(400).json({ error: 'PIN must be 6 digits' });
    }
    const { salt, hash } = hashPin(pin);
    await User.updateOne({ _id: req.user._id }, { $set: { pinSalt: salt, pinHash: hash } });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/pin/verify', requireAuth, rateLimitMiddleware, async (req, res) => {
  try {
    const { pin } = req.body || {};
    const user = await User.findById(req.user._id);
    if (!user?.pinHash || !user?.pinSalt) {
      return res.status(400).json({ error: 'PIN not set' });
    }
    const ok = verifyPin(pin, user.pinSalt, user.pinHash);
    if (!ok) return res.status(401).json({ error: 'Invalid PIN' });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/biometric', requireAuth, async (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  await User.updateOne({ _id: req.user._id }, { $set: { biometricEnabled: enabled } });
  return res.json({ ok: true, biometricEnabled: enabled });
});

router.get('/me', requireAuth, async (req, res) => {
  const u = req.user;
  return res.json({
    id: u._id,
    phone: u.phone,
    countryCode: u.countryCode,
    displayName: u.displayName,
    about: u.about,
    avatarKey: u.avatarKey || null,
    profileEnc: u.profileEnc,
    biometricEnabled: u.biometricEnabled,
    hasPin: Boolean(u.pinHash),
    identityPublicKey: u.identityPublicKey,
    partition: u.tenantPartition,
    lastSeenPrivacy: u.lastSeenPrivacy || 'everyone',
    onlinePrivacy: u.onlinePrivacy || 'same',
  });
});

/** Only this user's own profile objects may be removed. */
function ownProfileKey(userId, key) {
  if (!key || typeof key !== 'string') return null;
  const normalized = key.replace(/^\/+/, '');
  const prefix = `profile/${userId}/`;
  if (!normalized.startsWith(prefix) || normalized.includes('..')) return null;
  return normalized;
}

function profileObjectId(key) {
  const id = String(key).split('/').pop();
  return /^\d+$/.test(id) ? BigInt(id) : null;
}

async function deleteReplacedAvatar(userId, previousKey) {
  // Read the row again so a second upload that already saved cannot be removed.
  const fresh = await User.findById(userId).select('avatarKey').lean();
  const keep = fresh?.avatarKey ? ownProfileKey(userId, fresh.avatarKey) : null;
  const keepId = keep ? profileObjectId(keep) : null;
  const prefix = `profile/${userId}/`;
  const doomed = new Set();
  const previous = ownProfileKey(userId, previousKey);
  if (previous && previous !== keep) doomed.add(previous);
  try {
    const listed = await listKeys(prefix);
    for (const key of listed) {
      if (!key.startsWith(prefix) || key.includes('..') || key === keep) continue;
      const id = profileObjectId(key);
      // A higher id is an upload that has not been saved on the profile yet.
      if (keepId !== null && id !== null && id > keepId) continue;
      doomed.add(key);
    }
  } catch (err) {
    console.error('[profile] could not list previous photos:', err.message || err);
  }
  doomed.delete(keep);
  for (const key of doomed) {
    try {
      const status = await deleteMedia(key);
      console.log('[profile] deleted s3 object', key, 'status', status);
    } catch (err) {
      console.error('[profile] could not delete previous photo:', key, err.message || err);
    }
  }
  if (keep) console.log('[profile] kept s3 object', keep);
}

router.patch('/privacy', requireAuth, rateLimitMiddleware, async (req, res) => {
  const lastSeenPrivacy = String(req.body?.lastSeenPrivacy || '');
  const onlinePrivacy = String(req.body?.onlinePrivacy || '');
  const update = {};
  if (['everyone', 'contacts', 'nobody'].includes(lastSeenPrivacy)) update.lastSeenPrivacy = lastSeenPrivacy;
  if (['same', 'nobody'].includes(onlinePrivacy)) update.onlinePrivacy = onlinePrivacy;
  if (update.lastSeenPrivacy === 'nobody') update.onlinePrivacy = 'nobody';
  if (Object.keys(update).length) await User.updateOne({ _id: req.user._id }, { $set: update });
  const u = await User.findById(req.user._id).lean();
  return res.json({
    ok: true,
    lastSeenPrivacy: u.lastSeenPrivacy || 'everyone',
    onlinePrivacy: u.onlinePrivacy || 'same',
  });
});

router.patch('/profile', requireAuth, rateLimitMiddleware, async (req, res) => {
  const { displayName, about, avatarKey, lastSeenPrivacy, onlinePrivacy } = req.body || {};
  const update = {};
  const unset = {};
  const previousAvatar = req.user.avatarKey || '';
  if (displayName != null) update.displayName = String(displayName).trim().slice(0, 25);
  if (about != null) update.about = String(about).slice(0, 139);
  if (['everyone', 'contacts', 'nobody'].includes(String(lastSeenPrivacy || ''))) {
    update.lastSeenPrivacy = String(lastSeenPrivacy);
  }
  if (['same', 'nobody'].includes(String(onlinePrivacy || ''))) {
    update.onlinePrivacy = String(onlinePrivacy);
  }
  if (update.lastSeenPrivacy === 'nobody') update.onlinePrivacy = 'nobody';
  let nextAvatar = null;
  if (avatarKey !== undefined) {
    nextAvatar = avatarKey ? String(avatarKey) : '';
    if (nextAvatar && !ownProfileKey(req.user._id, nextAvatar)) {
      return res.status(400).json({ error: 'Invalid profile photo' });
    }
    if (nextAvatar) update.avatarKey = nextAvatar;
    else unset.avatarKey = 1;
  }
  const ops = {};
  if (Object.keys(update).length) ops.$set = update;
  if (Object.keys(unset).length) ops.$unset = unset;
  if (Object.keys(ops).length) await User.updateOne({ _id: req.user._id }, ops);
  if (nextAvatar !== null) await deleteReplacedAvatar(req.user._id, previousAvatar);
  const u = await User.findById(req.user._id).lean();
  return res.json({
    ok: true,
    user: {
      id: u._id,
      phone: u.phone,
      countryCode: u.countryCode,
      displayName: u.displayName,
      about: u.about,
      avatarKey: u.avatarKey || null,
      identityPublicKey: u.identityPublicKey,
      lastSeenPrivacy: u.lastSeenPrivacy || 'everyone',
      onlinePrivacy: u.onlinePrivacy || 'same',
    },
  });
});

/** Store FCM token so the phone can be notified when the app is closed. */
router.post('/push-token', requireAuth, rateLimitMiddleware, async (req, res) => {
  const token = String(req.body?.token || '').trim();
  const deviceId = String(req.body?.deviceId || 'android').trim().slice(0, 80);
  const platform = String(req.body?.platform || 'android').slice(0, 32);
  if (!token || token.length < 20) return res.status(400).json({ error: 'token required' });
  const user = await User.findById(req.user._id);
  if (!user) return res.status(404).json({ error: 'Not found' });
  await User.updateMany(
    { _id: { $ne: user._id }, 'devices.pushToken': token },
    { $unset: { 'devices.$[el].pushToken': 1 } },
    { arrayFilters: [{ 'el.pushToken': token }] },
  );
  const existing = user.devices.find((d) => String(d.deviceId) === deviceId);
  if (existing) {
    existing.pushToken = token;
    existing.platform = platform || existing.platform;
    existing.lastSeenAt = new Date();
  } else {
    user.devices.push({ deviceId, platform, pushToken: token, lastSeenAt: new Date() });
  }
  await user.save();
  return res.json({ ok: true });
});

/** Publish this device's E2E identity public key (P-256, uncompressed, base64). */
router.post('/keys', requireAuth, rateLimitMiddleware, async (req, res) => {
  const key = String(req.body?.identityPublicKey || '');
  if (key.length < 60 || key.length > 200) return res.status(400).json({ error: 'Invalid key' });
  const user = await User.findById(req.user._id);
  if (!user) return res.status(404).json({ error: 'Not found' });
  rememberIdentityKey(user, key);
  await user.save();
  return res.json({ ok: true, identityPublicKeys: user.identityPublicKeys || [] });
});

export default router;
