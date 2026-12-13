import { presenceForViewer } from './presencePrivacy.js';

export const PUBLIC_USER_FIELDS =
  '_id phone countryCode displayName about avatarKey identityPublicKey lastSeenAt lastSeenPrivacy onlinePrivacy contactIds';

export function publicUser(u, viewer) {
  if (!u) return null;
  const presence = presenceForViewer(u, viewer);
  return {
    id: u._id,
    phone: u.phone,
    countryCode: u.countryCode,
    displayName: u.displayName || '',
    about: u.about || '',
    avatarKey: u.avatarKey || null,
    identityPublicKey: u.identityPublicKey || '',
    isOnline: presence.isOnline,
    lastSeenAt: presence.lastSeenAt,
  };
}
