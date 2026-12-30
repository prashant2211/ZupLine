import { presenceForViewer } from './presencePrivacy.js';

export const PUBLIC_USER_FIELDS =
  '_id phone countryCode displayName about avatarKey identityPublicKey identityPublicKeys devices.lastSeenAt devices.publicKey lastSeenAt lastSeenPrivacy onlinePrivacy contactIds business';

export function identityKeyList(u) {
  const out = [];
  const seen = new Set();
  const add = (k) => {
    const s = String(k || '').trim();
    if (s.length < 40 || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  add(u?.identityPublicKey);
  for (const k of u?.identityPublicKeys || []) add(k);
  for (const d of u?.devices || []) add(d?.publicKey);
  return out;
}

export function rememberIdentityKey(user, key) {
  if (!user) return;
  const next = String(key || '').trim();
  if (!Array.isArray(user.identityPublicKeys)) user.identityPublicKeys = [];
  const prev = String(user.identityPublicKey || '').trim();
  if (prev && prev !== next) {
    if (!user.identityPublicKeys.includes(prev)) user.identityPublicKeys.push(prev);
  }
  if (next) {
    if (!user.identityPublicKeys.includes(next)) user.identityPublicKeys.push(next);
    user.identityPublicKey = next;
  }
  for (const d of user.devices || []) {
    const pk = String(d?.publicKey || '').trim();
    if (pk && !user.identityPublicKeys.includes(pk)) user.identityPublicKeys.push(pk);
  }
  if (user.identityPublicKeys.length > 24) {
    user.identityPublicKeys = user.identityPublicKeys.slice(-24);
  }
}

export function publicUser(u, viewer) {
  if (!u) return null;
  const presence = presenceForViewer(u, viewer);
  const keys = identityKeyList(u);
  return {
    id: u._id,
    phone: u.phone,
    countryCode: u.countryCode,
    displayName: u.displayName || '',
    about: u.about || '',
    avatarKey: u.avatarKey || null,
    identityPublicKey: u.identityPublicKey || keys[0] || '',
    identityPublicKeys: keys,
    isOnline: presence.isOnline,
    lastSeenAt: presence.lastSeenAt,
    ...(u.business ? { business: { verified: Boolean(u.business.verified) } } : {}),
  };
}
