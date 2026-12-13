import crypto from 'crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;

/**
 * AES-256-GCM helpers for at-rest / in-transit envelope encryption.
 * True E2E keys are generated client-side; server stores only encrypted blobs
 * and optional sealed envelopes for multi-device delivery.
 */
export function generateKey() {
  return crypto.randomBytes(32);
}

export function keyFromSecret(secret, salt = 'lets-talk-v1') {
  return crypto.scryptSync(String(secret), salt, 32);
}

export function encryptAesGcm(plaintext, key) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const enc = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  // iv | tag | ciphertext
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decryptAesGcm(payloadB64, key) {
  const buf = Buffer.from(payloadB64, 'base64');
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const data = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = crypto.createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function encryptJson(obj, key) {
  return encryptAesGcm(JSON.stringify(obj), key);
}

export function decryptJson(payloadB64, key) {
  const raw = decryptAesGcm(payloadB64, key);
  return JSON.parse(raw.toString('utf8'));
}

/** Hash PIN with salt for local unlock verification mirrored server-side (optional). */
export function hashPin(pin, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), s, 32).toString('hex');
  return { salt: s, hash };
}

export function verifyPin(pin, salt, hash) {
  const check = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(check, 'hex'), Buffer.from(hash, 'hex'));
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function randomOtp(digits = 6) {
  const max = 10 ** digits;
  const n = crypto.randomInt(0, max);
  return String(n).padStart(digits, '0');
}
