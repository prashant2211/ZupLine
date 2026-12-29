import { Router } from 'express';
import { Attendance, Meeting, Room, RoomMember } from '../models/Work.js';
import { newId } from '../services/social/posts.js';
import { addToRoom, peopleMap } from '../services/work/access.js';
import { bad, before, clean, denied, handle, ids, str, when } from '../services/work/errors.js';
import { roomPeople, tellRoom } from '../services/work/live.js';
import { control, declineCall, findMeeting, isHost, joinMeeting, meetingView, nextTime, startCall } from '../services/work/meetings.js';
import { push, systemLine } from '../services/work/messages.js';

const router = Router({ mergeParams: true });
const REPEATS = ['none', 'daily', 'weekdays', 'weekly', 'monthly'];

async function list(seat, rows, extra = {}) {
  return { meetings: rows.map((m) => meetingView(m, seat)), people: await peopleMap(seat.cid, rows.map((m) => m.hostId)), ...extra };
}

/** Live and coming meetings, and the meeting rooms of the company. */
router.get('/meetings', handle(async (req) => {
  const { seat } = req;
  const mine = (await RoomMember.find({ userId: seat.uid, companyId: seat.cid }).select('roomId').limit(2000).lean()).map((m) => m.roomId);
  if (req.query.list === 'past') {
    const rows = await Meeting.find({ roomId: { $in: mine }, endedAt: { $ne: null }, live: false, ...before(req) }).sort({ _id: -1 }).limit(40).lean();
    return list(seat, rows, { next: rows.length === 40 ? rows.at(-1)._id : null });
  }
  const [live, coming, spaces] = await Promise.all([
    Meeting.find({ roomId: { $in: mine }, live: true, kind: { $ne: 'space' } }).limit(50).lean(),
    Meeting.find({ roomId: { $in: mine }, live: false, cancelled: false, nextAt: { $ne: null } }).sort({ nextAt: 1 }).limit(100).lean(),
    seat.isGuest ? [] : Meeting.find({ companyId: seat.cid, kind: 'space', cancelled: false }).sort({ title: 1 }).limit(200).lean(),
  ]);
  return list(seat, [...live, ...coming, ...spaces]);
}));

function readMeeting(b, old) {
  const set = {};
  if (b.title !== undefined || !old) set.title = clean(b.title, 100) || 'Meeting';
  if (b.agenda !== undefined) set.agenda = clean(b.agenda, 2000);
  if (b.startsAt !== undefined) {
    set.startsAt = when(b.startsAt);
    if (!set.startsAt || set.startsAt < Date.now() - 300_000) throw bad(400, 'Choose a time in the future');
  }
  if (Number.isInteger(b.minutes) && b.minutes >= 5 && b.minutes <= 1440) set.minutes = b.minutes;
  if (REPEATS.includes(b.repeat)) set.repeat = b.repeat;
  if (Number.isInteger(b.offset) && Math.abs(b.offset) <= 840) set.offset = b.offset;
  for (const k of ['video', 'waiting', 'muteOnEntry', 'memberShare']) if (typeof b[k] === 'boolean') set[k] = b[k];
  const all = { ...old, ...set };
  if (all.startsAt && (set.startsAt || set.repeat)) set.nextAt = nextTime(all, new Date(Math.min(Date.now(), +all.startsAt)));
  return set;
}

router.post('/meetings', handle(async (req) => {
  const { seat } = req;
  seat.needStaff();
  const b = req.body || {};
  const kind = b.kind === 'space' ? 'space' : 'meeting';
  const set = readMeeting(b);
  if (kind === 'space') Object.assign(set, { startsAt: undefined, nextAt: undefined, repeat: 'none' });
  const people = (await seat.colleagues(ids(b.people))).map((m) => m.userId);
  let room;
  if (str(b.roomId)) ({ room } = await seat.room(str(b.roomId)));
  else {
    room = (await Room.create({ _id: newId(), companyId: seat.cid, kind: 'meeting', name: set.title, isPrivate: kind !== 'space', by: seat.uid })).toObject();
    await addToRoom(room, [seat.uid], { lead: true });
    await addToRoom(room, people);
  }
  const m = (await Meeting.create({ _id: newId(), companyId: seat.cid, roomId: room._id, kind, hostId: seat.uid, ...set })).toObject();
  if (m.startsAt) {
    await systemLine(room, seat.uid, `Scheduled ${m.title}`, { kind: 'meeting', meetingId: m._id });
    const others = (await roomPeople(room._id)).filter((id) => id !== seat.uid);
    void push(seat.cid, others, { title: seat.company.name, body: `${seat.member.name} invited you to ${m.title}`, companyId: seat.cid, roomId: room._id, meetingId: m._id }).catch(() => {});
  }
  await tellRoom(room._id, { t: 'work.meeting', companyId: seat.cid, meetingId: m._id });
  return { meeting: meetingView(m, seat) };
}));

router.get('/meetings/:id', handle(async (req) => {
  const { seat } = req;
  const m = await findMeeting(seat, str(req.params.id));
  const people = await roomPeople(m.roomId);
  return { meeting: meetingView(m, seat), invited: await peopleMap(seat.cid, [...new Set([m.hostId, ...people.slice(0, 500)])]) };
}));

router.patch('/meetings/:id', handle(async (req) => {
  const { seat } = req;
  const m = await findMeeting(seat, str(req.params.id));
  // Notes belong to everyone in the meeting, the rest to the host.
  const notes = req.body?.notes !== undefined ? { notes: clean(req.body.notes, 20_000) } : {};
  const { notes: _, ...rest } = req.body || {};
  const set = { ...notes, ...(Object.keys(rest).length ? readMeeting(rest, m) : {}) };
  if (Object.keys(rest).length && !isHost(seat, m)) throw denied('Only the host can change this meeting');
  await Meeting.updateOne({ _id: m._id }, { $set: set });
  if (set.startsAt) await systemLine(await Room.findById(m.roomId).lean(), seat.uid, `Moved ${set.title || m.title}`, { kind: 'meeting', meetingId: m._id });
  await tellRoom(m.roomId, { t: 'work.meeting', companyId: seat.cid, meetingId: m._id });
  return { meeting: meetingView(await Meeting.findById(m._id).lean(), seat) };
}));

router.post('/meetings/:id/people', handle(async (req) => {
  const { seat } = req;
  const m = await findMeeting(seat, str(req.params.id));
  const room = await Room.findById(m.roomId).lean();
  if (room.kind !== 'meeting') throw denied('Add people to the chat instead');
  const people = (await seat.colleagues(ids(req.body?.people))).map((p) => p.userId);
  const added = await addToRoom(room, people);
  void push(seat.cid, added, { title: seat.company.name, body: `${seat.member.name} invited you to ${m.title}`, companyId: seat.cid, roomId: room._id, meetingId: m._id }).catch(() => {});
  return { added: added.length };
}));

router.delete('/meetings/:id', handle(async (req) => {
  const { seat } = req;
  const m = await findMeeting(seat, str(req.params.id));
  if (!isHost(seat, m)) throw denied('Only the host can cancel this meeting');
  if (m.live) throw bad(409, 'End the meeting first');
  await Meeting.updateOne({ _id: m._id }, { $set: { cancelled: true, nextAt: null } });
  await systemLine(await Room.findById(m.roomId).lean(), seat.uid, `Cancelled ${m.title}`);
  await tellRoom(m.roomId, { t: 'work.meeting', companyId: seat.cid, meetingId: m._id });
}));

router.get('/meetings/:id/attendance', handle(async (req) => {
  const { seat } = req;
  const m = await findMeeting(seat, str(req.params.id));
  if (!isHost(seat, m)) throw denied('Only the host can see this');
  const rows = await Attendance.find({ meetingId: m._id }).sort({ joinedAt: 1 }).limit(2000).lean();
  return { items: rows.map((a) => ({ userId: a.userId, name: a.name, joinedAt: a.joinedAt, leftAt: a.leftAt || null })) };
}));

router.post('/meetings/:id/join', handle((req) => joinMeeting(req.seat, str(req.params.id))));
router.post('/meetings/:id/decline', handle((req) => declineCall(req.seat, str(req.params.id))));
router.post('/meetings/:id/control', handle((req) => control(req.seat, str(req.params.id), { action: str(req.body?.action), userId: str(req.body?.userId), on: req.body?.on === true })));
router.post('/rooms/:id/call', handle((req) => startCall(req.seat, str(req.params.id), { video: req.body?.video === true })));

export default router;
