export const PUBLIC_USER_FIELDS =
  '_id phone countryCode displayName about avatarKey identityPublicKey isOnline lastSeenAt';

export function publicUser(u) {
  if (!u) return null;
  return {
    id: u._id,
    phone: u.phone,
    countryCode: u.countryCode,
    displayName: u.displayName || '',
    about: u.about || '',
    avatarKey: u.avatarKey || null,
    identityPublicKey: u.identityPublicKey || '',
    isOnline: Boolean(u.isOnline),
    lastSeenAt: u.lastSeenAt || null,
  };
}
