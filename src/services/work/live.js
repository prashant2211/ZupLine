import { RoomMember } from '../../models/Work.js';
import { emitToUsers } from '../realtime.js';
import { isOpen } from './lock.js';

/** Socket side of Work. A phone gets what was written only while its Work PIN session is open. */
const OPEN_MS = 10 * 60_000;
const MAX_TYPING_ROOM = 100;

/** Events a phone may get while Work is locked: they say that something happened, not what. */
const WHILE_LOCKED = new Set(['work.ring', 'work.ring_end', 'work.company', 'work.invite']);

export function workEventFor(ws, event) {
  if (ws._workUntil > Date.now() || WHILE_LOCKED.has(event.t)) return event;
  return event.t === 'work.message' && event.loud ? { t: 'work.news', companyId: event.companyId } : null;
}

export const roomPeople = async (roomId) =>
  (await RoomMember.find({ roomId }).select('userId').lean()).map((m) => m.userId);

export async function tellRoom(roomId, event) {
  emitToUsers(await roomPeople(roomId), { ...event, roomId });
}

export async function onWorkSignal(ws, msg) {
  if (msg.t === 'work.open') {
    ws._workUntil = (await isOpen(msg.token, ws.userId)) ? Date.now() + OPEN_MS : 0;
    return;
  }
  if (msg.t === 'work.close') {
    ws._workUntil = 0;
    return;
  }
  if (msg.t !== 'work.typing' || !(ws._workUntil > Date.now())) return;
  const roomId = String(msg.roomId || '');
  const now = Date.now();
  if (ws._workTyped > now - 1500) return;
  ws._workTyped = now;
  const people = await RoomMember.find({ roomId }).select('userId').limit(MAX_TYPING_ROOM + 1).lean();
  if (people.length > MAX_TYPING_ROOM || !people.some((p) => p.userId === ws.userId)) return;
  emitToUsers(people.map((p) => p.userId).filter((id) => id !== ws.userId), { t: 'work.typing', roomId, userId: ws.userId });
}
