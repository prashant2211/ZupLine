import crypto from 'crypto';
import { identityKeyList } from '../userView.js';
import { seal, unseal } from './core.js';

/**
 * The same encryption the phone app uses (mobile/lib/core/crypto/aes_gcm.dart), for numbers whose
 * "phone" is this server: P-256 agreement, then AES-256-GCM as `iv | ciphertext | tag`.
 */
const sha = (a, label) => crypto.createHash('sha256').update(a).update(label, 'utf8').digest();

export function newKeys() {
  const e = crypto.createECDH('prime256v1');
  e.generateKeys();
  return { publicKey: e.getPublicKey('base64', 'uncompressed'), key: seal(e.getPrivateKey('hex').padStart(64, '0')) };
}

const privates = new Map(); // number id -> ECDH
function ecdhOf(number) {
  let e = privates.get(number._id);
  if (!e) {
    e = crypto.createECDH('prime256v1');
    e.setPrivateKey(Buffer.from(unseal(number.key).toString('utf8'), 'hex'));
    privates.set(number._id, e);
    if (privates.size > 5000) privates.delete(privates.keys().next().value);
  }
  return e;
}

function keyWith(number, user, publicKey) {
  const pair = sha(ecdhOf(number).computeSecret(Buffer.from(publicKey, 'base64')), 'lets-talk/pair/v1');
  const [a, b] = [String(number.userId), String(user._id)].sort();
  return sha(pair, `${a}:${b}:direct`);
}

/** The newest key first, then the ones this person had on earlier phones. */
export function chatKeys(number, user) {
  const out = [];
  for (const pub of identityKeyList(user)) {
    try {
      out.push(keyWith(number, user, pub));
    } catch {
      // Not a usable public key.
    }
  }
  return out;
}

export function encryptBytes(data, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, c.update(data), c.final(), c.getAuthTag()]);
}
export function decryptBytes(buf, key) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]);
}
export const encryptText = (text, key) => encryptBytes(Buffer.from(text, 'utf8'), key).toString('base64');

export function decryptText(cipher, keys) {
  const buf = Buffer.from(cipher, 'base64');
  for (const k of keys) {
    try {
      return { text: decryptBytes(buf, k).toString('utf8'), key: k };
    } catch {
      // Written with another key.
    }
  }
  return null;
}

/** Files come as one block, or in blocks of 8 MB that start with ZLCH. */
export function decryptFile(raw, keys) {
  for (const k of keys) {
    try {
      if (raw.subarray(0, 4).toString('latin1') !== 'ZLCH') return decryptBytes(raw, k);
      const parts = [];
      for (let at = 9; at + 4 <= raw.length; ) {
        const n = raw.readUInt32BE(at);
        parts.push(decryptBytes(raw.subarray(at + 4, at + 4 + n), k));
        at += 4 + n;
      }
      return Buffer.concat(parts);
    } catch {
      // Try the next key.
    }
  }
  return null;
}
