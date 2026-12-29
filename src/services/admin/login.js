import crypto from 'crypto';
import bcrypt from 'bcryptjs';

export const hashPassword = (password) => bcrypt.hash(password, 12);

// Checked when the email does not exist, so the answer takes as long either way.
const nobody = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 12);
export const checkPassword = async (password, hash) => (await bcrypt.compare(password, hash || nobody)) && Boolean(hash);

const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const newTotpSecret = () => [...crypto.randomBytes(32)].map((b) => ABC[b % 32]).join('');
export const totpLink = (email, secret) => `otpauth://totp/ZupLine%20Admin:${encodeURIComponent(email)}?secret=${secret}&issuer=ZupLine%20Admin`;

function decode(secret) {
  let bits = '';
  for (const c of secret) bits += ABC.indexOf(c).toString(2).padStart(5, '0');
  return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
}

export function totpAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', decode(secret)).update(counter).digest();
  const at = h[19] & 15;
  return String((h.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** Returns the time step the code belongs to, or 0. A step that was used before is refused. */
export function checkTotp(secret, code, last = 0) {
  if (!secret || !/^\d{6}$/.test(code)) return 0;
  const now = Math.floor(Date.now() / 30_000);
  for (const step of [now, now - 1, now + 1]) {
    if (step > last && crypto.timingSafeEqual(Buffer.from(totpAt(secret, step)), Buffer.from(code))) return step;
  }
  return 0;
}
