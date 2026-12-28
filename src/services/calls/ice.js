import crypto from 'crypto';

const STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
];

const LOGIN_TTL_SEC = 24 * 3600;
const setting = (name) => String(process.env[name] || '').trim();

/**
 * Our own coturn (deploy/setup-turn.sh): each user gets a login that expires, so the
 * relay cannot be used by strangers. TURN_URLS/USERNAME/CREDENTIAL is for a hosted relay.
 */
function relay(userId) {
  const host = setting('TURN_HOST');
  const secret = setting('TURN_SECRET');
  if (host && secret) {
    const username = `${Math.floor(Date.now() / 1000) + LOGIN_TTL_SEC}:${userId}`;
    return {
      urls: [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`],
      username,
      credential: crypto.createHmac('sha1', secret).update(username).digest('base64'),
    };
  }
  const urls = setting('TURN_URLS').split(',').map((s) => s.trim()).filter(Boolean);
  const username = setting('TURN_USERNAME');
  const credential = setting('TURN_CREDENTIAL');
  return urls.length && username && credential ? { urls, username, credential } : null;
}

export function iceServers(userId = 'server') {
  const own = relay(userId);
  return own ? [{ urls: STUN }, own] : [{ urls: STUN }];
}

export const hasCustomTurn = () => Boolean(relay('server'));
