import { isUserOnline } from './realtime.js';

const LAST_SEEN = new Set(['everyone', 'contacts', 'nobody']);
const ONLINE = new Set(['same', 'nobody']);

export function normalizeLastSeenPrivacy(v) {
  const s = String(v || 'everyone');
  return LAST_SEEN.has(s) ? s : 'everyone';
}

export function normalizeOnlinePrivacy(v) {
  const s = String(v || 'same');
  return ONLINE.has(s) ? s : 'same';
}

function idsOf(user) {
  return (user?.contactIds || []).map(String);
}

export function isContactOf(owner, otherId) {
  if (!owner || !otherId) return false;
  return idsOf(owner).includes(String(otherId));
}

/** WhatsApp-style: if you hide last seen, you cannot see others'. */
export function canSeeLastSeen(subject, viewer) {
  if (!subject || !viewer) return false;
  if (String(subject._id) === String(viewer._id)) return true;
  const theirs = normalizeLastSeenPrivacy(subject.lastSeenPrivacy);
  const mine = normalizeLastSeenPrivacy(viewer.lastSeenPrivacy);
  if (theirs === 'nobody' || mine === 'nobody') return false;
  if (theirs === 'contacts' && !isContactOf(subject, viewer._id)) return false;
  if (mine === 'contacts' && !isContactOf(viewer, subject._id)) return false;
  return true;
}

export function canSeeOnline(subject, viewer) {
  if (!canSeeLastSeen(subject, viewer)) return false;
  return normalizeOnlinePrivacy(subject.onlinePrivacy) !== 'nobody';
}

export function presenceForViewer(subject, viewer) {
  if (!subject) return { isOnline: false, lastSeenAt: null };
  const live = isUserOnline(subject._id);
  const showLast = canSeeLastSeen(subject, viewer);
  const showOnline = showLast && canSeeOnline(subject, viewer);
  return {
    isOnline: Boolean(showOnline && live),
    lastSeenAt: showLast ? subject.lastSeenAt || null : null,
  };
}

export function presenceEventForViewer(subject, viewer, online, lastSeenAt) {
  const showLast = canSeeLastSeen(subject, viewer);
  const showOnline = showLast && canSeeOnline(subject, viewer);
  return {
    online: Boolean(showOnline && online),
    lastSeenAt: showLast ? lastSeenAt || subject?.lastSeenAt || null : null,
  };
}
