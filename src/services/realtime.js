/**
 * Thin bridge so HTTP routes can push events to connected WebSocket clients
 * without importing the gateway (which is created after routes are mounted).
 */
let sink = null;

let watcher = null;
/** Lets the platform see events for business numbers, which have no phone of their own. */
export const watchPeople = (fn) => (watcher = fn);
export const watched = (userIds, event) => watcher?.(userIds, event);

export function setRealtimeSink(fn) {
  sink = fn;
}

export function isUserOnline(userId) {
  return sink?.isOnline?.(userId) || false;
}

export function emitToUsers(userIds, event) {
  if (!sink) return;
  const ids = [...new Set((userIds || []).map(String))];
  if (ids.length) sink.send(ids, event);
}

/** Whether someone has Work open right now, on any phone. */
export function isAtWork(userId) {
  return sink?.isAtWork?.(userId) || false;
}
