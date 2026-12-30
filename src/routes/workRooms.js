import { commandsIn, onWorkReaction, pressButton, runCommand } from '../services/platform/workApps.js';
import { Router } from 'express';
import { Confirmed, Member, Message, Room, RoomMember, Saved, Scheduled, Task, Team, TeamMember, WorkFile } from '../models/Work.js';
import { emitToUsers } from '../services/realtime.js';
import { isDuplicate, newId } from '../services/social/posts.js';
import { addToRoom, addToTeam, directId, dropFromRoom, dropFromTeam, keyOfName, peopleMap, person } from '../services/work/access.js';
import { bad, before, clean, denied, handle, ids, likeSafe, missing, str, when } from '../services/work/errors.js';
import { fileView } from '../services/work/files.js';
import { roomPeople, tellRoom } from '../services/work/live.js';
import { announceChange, deleteMessage, MAX_TEXT, pack, push, sendMessage, systemLine, views } from '../services/work/messages.js';

const router = Router({ mergeParams: true });
const PAGE = 40;

// ---------------------------------------------------------------- lists

function roomView(r, me, uid) {
  return {
    id: r._id, kind: r.kind, teamId: r.teamId, name: r.name, topic: r.topic, isPrivate: r.isPrivate, leadsOnly: r.leadsOnly, isMain: r.isMain,
    archived: r.archived, members: r.members, pins: r.pins, seq: r.seq, lastAt: r.lastAt || r.createdAt, last: r.last?.text ? { by: r.last.by, name: r.last.name, text: r.last.text } : null,
    unread: me ? Math.max(0, r.seq - me.read) : 0, read: me?.read || 0, muted: Boolean(me?.muted), starred: Boolean(me?.starred), hidden: Boolean(me?.hidden), lead: Boolean(me?.lead), joined: Boolean(me),
    ...(r.kind === 'direct' ? { with: otherIn(r._id, uid) } : {}),
  };
}

const otherIn = (id, uid) => {
  const [a, b] = id.split('.').slice(2);
  return a === uid ? b : a;
};

/** Everything the first screen needs, in one answer. */
router.get('/home', handle(async (req) => {
  const { seat } = req;
  const mine = await RoomMember.find({ userId: seat.uid, companyId: seat.cid }).limit(2000).lean();
  const at = new Map(mine.map((m) => [m.roomId, m]));
  const [rooms, seats] = await Promise.all([
    Room.find({ _id: { $in: [...at.keys()] } }).lean(),
    TeamMember.find({ userId: seat.uid, companyId: seat.cid }).lean(),
  ]);
  const teams = await Team.find({ _id: { $in: seats.map((s) => s.teamId) } }).lean();
  const list = rooms.map((r) => roomView(r, at.get(r._id), seat.uid)).sort((a, b) => b.lastAt - a.lastAt);
  const activity = await Message.countDocuments({ companyId: seat.cid, tell: seat.uid, deleted: false, ...(seat.member.activityRead ? { _id: { $gt: seat.member.activityRead } } : {}) }).limit(100);
  const tasks = await Task.countDocuments({ companyId: seat.cid, assignee: seat.uid, state: { $in: ['todo', 'doing'] } }).limit(100);
  return {
    rooms: list, activity, tasks,
    teams: teams.map((t) => teamView(t, seats.find((s) => s.teamId === t._id))),
    people: await peopleMap(seat.cid, list.filter((r) => r.kind === 'direct').map((r) => r.with)),
  };
}));

// ---------------------------------------------------------------- teams

const teamView = (t, me) => ({ id: t._id, name: t.name, about: t.about, color: t.color, isPrivate: t.isPrivate, members: t.members, lead: Boolean(me?.lead), joined: Boolean(me) });

router.get('/teams', handle(async (req) => {
  const { seat } = req;
  seat.needStaff();
  const teams = await Team.find({ companyId: seat.cid, ...(seat.isAdmin ? {} : { isPrivate: false }) }).sort({ name: 1 }).limit(500).lean();
  const mine = new Map((await TeamMember.find({ userId: seat.uid, companyId: seat.cid }).lean()).map((m) => [m.teamId, m]));
  return { teams: teams.map((t) => teamView(t, mine.get(t._id))) };
}));

async function staff(seat, list) {
  return (await Member.find({ _id: { $in: list.map((id) => `${seat.cid}:${id}`) }, active: true }).select('userId').lean()).map((m) => m.userId);
}

router.post('/teams', handle(async (req) => {
  const { seat } = req;
  seat.needStaff();
  if (!seat.isAdmin && seat.company.policy?.memberTeams === false) throw denied('Only company admins can create teams');
  const name = clean(req.body?.name, 60);
  if (!name) throw bad(400, 'Enter a team name');
  if ((await Team.countDocuments({ companyId: seat.cid })) >= 1000) throw bad(409, 'This company has the most teams it can have');
  const team = (await Team.create({ _id: newId(), companyId: seat.cid, name, about: clean(req.body?.about, 200), color: clean(req.body?.color, 9), isPrivate: req.body?.isPrivate === true, by: seat.uid })).toObject();
  await Room.create({ _id: newId(), companyId: seat.cid, kind: 'channel', teamId: team._id, name: 'general', topic: `Everyone in ${name}`, isMain: true, by: seat.uid });
  await addToTeam(team, [seat.uid], { lead: true });
  await addToTeam(team, await staff(seat, ids(req.body?.people)));
  await seat.log(`Created the team ${name}`);
  return { team: teamView(await Team.findById(team._id).lean(), { lead: true }) };
}));

router.get('/teams/:id', handle(async (req) => {
  const { seat } = req;
  const { team, me, leads } = await seat.team(str(req.params.id));
  const channels = await Room.find({ teamId: team._id }).sort({ name: 1 }).lean();
  const at = new Map((await RoomMember.find({ _id: { $in: channels.map((c) => `${c._id}:${seat.uid}`) } }).lean()).map((m) => [m.roomId, m]));
  const members = await TeamMember.find({ teamId: team._id }).limit(500).lean();
  const lead = new Set(members.filter((m) => m.lead).map((m) => m.userId));
  return {
    team: teamView(team, me), leads,
    channels: channels.filter((c) => at.has(c._id) || (!c.isPrivate && me)).map((c) => roomView(c, at.get(c._id), seat.uid)),
    people: (await peopleMap(seat.cid, members.map((m) => m.userId))).map((p) => ({ ...p, lead: lead.has(p.id) })),
  };
}));

router.patch('/teams/:id', handle(async (req) => {
  const { team, leads } = await req.seat.team(str(req.params.id));
  if (!leads) throw denied('Only team leads can do this');
  const set = {};
  if (req.body?.name !== undefined) set.name = clean(req.body.name, 60) || team.name;
  if (req.body?.about !== undefined) set.about = clean(req.body.about, 200);
  if (typeof req.body?.isPrivate === 'boolean') set.isPrivate = req.body.isPrivate;
  if (typeof req.body?.lead?.on === 'boolean') await TeamMember.updateOne({ _id: `${team._id}:${str(req.body.lead.id)}` }, { $set: { lead: req.body.lead.on } });
  if (Object.keys(set).length) await Team.updateOne({ _id: team._id }, { $set: set });
}));

router.post('/teams/:id/people', handle(async (req) => {
  const { seat } = req;
  const { team, me, leads } = await seat.team(str(req.params.id));
  const list = ids(req.body?.people);
  // Anyone from the company may join an open team by themselves.
  const joining = list.length === 1 && list[0] === seat.uid && !team.isPrivate && !me;
  if (!leads && !joining) throw denied('Only team leads can add people');
  const added = await addToTeam(team, await staff(seat, list));
  return { added: added.length };
}));

router.delete('/teams/:id/people/:user', handle(async (req) => {
  const { team, me, leads } = await req.seat.team(str(req.params.id));
  const user = str(req.params.user);
  if (user !== req.seat.uid && !leads) throw denied('Only team leads can remove people');
  if (user === req.seat.uid && me?.lead && (await TeamMember.countDocuments({ teamId: team._id, lead: true })) < 2 && team.members > 1) throw bad(409, 'Make someone else a team lead before you leave');
  await dropFromTeam(team, user);
}));

router.delete('/teams/:id', handle(async (req) => {
  const { seat } = req;
  const { team, leads } = await seat.team(str(req.params.id));
  if (!leads) throw denied('Only team leads can do this');
  const people = (await TeamMember.find({ teamId: team._id }).select('userId').lean()).map((m) => m.userId);
  // Channels are closed, not wiped: an admin may still need what was said there.
  const rooms = await Room.find({ teamId: team._id }).select('_id').lean();
  await Room.updateMany({ teamId: team._id }, { $set: { archived: true } });
  await RoomMember.deleteMany({ roomId: { $in: rooms.map((r) => r._id) } });
  await TeamMember.deleteMany({ teamId: team._id });
  await Team.deleteOne({ _id: team._id });
  await seat.log(`Deleted the team ${team.name}`);
  emitToUsers(people, { t: 'work.rooms', companyId: seat.cid });
}));

// ---------------------------------------------------------------- rooms

router.post('/rooms', handle(async (req) => {
  const { seat } = req;
  const b = req.body || {};
  if (b.kind === 'direct') {
    const [other] = await seat.colleagues([str(b.with)]);
    if (!other || other.userId === seat.uid) throw missing();
    const _id = directId(seat.cid, seat.uid, other.userId);
    await Room.create({ _id, companyId: seat.cid, kind: 'direct', by: seat.uid }).catch((err) => {
      if (!isDuplicate(err)) throw err;
    });
    const room = await Room.findById(_id).lean();
    await addToRoom(room, [seat.uid, other.userId]);
    return { room: roomView(await Room.findById(_id).lean(), await RoomMember.findById(`${_id}:${seat.uid}`).lean(), seat.uid), people: [await person(other)] };
  }
  seat.needStaff();
  const name = clean(b.name, 60);
  let team = null;
  if (b.kind === 'channel') {
    if (!name) throw bad(400, 'Enter a channel name');
    const found = await seat.team(str(b.teamId));
    if (!found.me) throw denied('Join the team first');
    team = found.team;
    if (await Room.exists({ teamId: team._id, name, archived: false })) throw bad(409, 'This team already has a channel with that name');
  }
  const wanted = b.kind === 'channel' && b.isPrivate !== true ? [] : await staff(seat, ids(b.people));
  if (b.kind !== 'channel' && !wanted.filter((u) => u !== seat.uid).length) throw bad(400, 'Choose at least one person');
  const room = (await Room.create({
    _id: newId(), companyId: seat.cid, kind: team ? 'channel' : 'group', teamId: team?._id || null, name, topic: clean(b.topic, 200),
    isPrivate: team ? b.isPrivate === true : true, leadsOnly: Boolean(team) && b.leadsOnly === true, by: seat.uid,
  })).toObject();
  await addToRoom(room, [seat.uid], { lead: true });
  let people = wanted;
  if (team) {
    const inTeam = (await TeamMember.find({ teamId: team._id }).select('userId').lean()).map((m) => m.userId);
    people = room.isPrivate ? wanted.filter((u) => inTeam.includes(u)) : inTeam;
  }
  await addToRoom(room, people);
  await systemLine(room, seat.uid, team ? 'Created this channel' : 'Created this group');
  return { room: roomView(await Room.findById(room._id).lean(), await RoomMember.findById(`${room._id}:${seat.uid}`).lean(), seat.uid) };
}));

router.get('/rooms/:id', handle(async (req) => {
  const { seat } = req;
  const { room, me, leads } = await seat.room(str(req.params.id));
  const members = await RoomMember.find({ roomId: room._id }).limit(500).lean();
  const at = new Map(members.map((m) => [m.userId, m]));
  return {
    room: roomView(room, me, seat.uid), leads,
    people: (await peopleMap(seat.cid, members.map((m) => m.userId))).map((p) => ({ ...p, lead: Boolean(at.get(p.id)?.lead), read: at.get(p.id)?.read || 0 })),
  };
}));

router.patch('/rooms/:id', handle(async (req) => {
  const { seat } = req;
  const { room, me, leads } = await seat.room(str(req.params.id));
  const b = req.body || {};
  const own = {};
  for (const k of ['muted', 'starred', 'hidden']) if (typeof b[k] === 'boolean') own[k] = b[k];
  if (Object.keys(own).length) await RoomMember.updateOne({ _id: me._id }, { $set: own });
  const set = {};
  if (b.name !== undefined) set.name = clean(b.name, 60) || room.name;
  if (b.topic !== undefined) set.topic = clean(b.topic, 200);
  if (typeof b.leadsOnly === 'boolean') set.leadsOnly = b.leadsOnly;
  if (typeof b.archived === 'boolean') set.archived = b.archived;
  if (b.lead && typeof b.lead.on === 'boolean') set._lead = true;
  if (Object.keys(set).length) {
    if (room.kind === 'direct' || (!leads && !(room.kind === 'group' && !set._lead && !set.archived))) throw denied('Only channel leads can do this');
    if (room.isMain && set.archived) throw denied('This channel cannot be archived');
    if (set._lead) await RoomMember.updateOne({ _id: `${room._id}:${str(b.lead.id)}` }, { $set: { lead: b.lead.on } });
    delete set._lead;
    if (Object.keys(set).length) await Room.updateOne({ _id: room._id }, { $set: set });
    if (set.name && set.name !== room.name) await systemLine(room, seat.uid, `Changed the name to ${set.name}`);
    if (set.archived) await systemLine(room, seat.uid, 'Archived this channel');
    await tellRoom(room._id, { t: 'work.rooms', companyId: seat.cid });
  }
}));

router.post('/rooms/:id/people', handle(async (req) => {
  const { seat } = req;
  const id = str(req.params.id);
  const list = ids(req.body?.people);
  const room = await Room.findById(id).lean();
  if (!room || room.companyId !== seat.cid || room.kind === 'direct') throw missing();
  // Joining an open channel of a team one belongs to.
  if (list.length === 1 && list[0] === seat.uid && room.kind === 'channel' && !room.isPrivate && room.teamId) {
    if (!(await TeamMember.exists({ _id: `${room.teamId}:${seat.uid}` }))) throw missing();
    await addToRoom(room, [seat.uid]);
    return { added: 1 };
  }
  const { leads } = await seat.room(id);
  if (room.kind === 'channel' && !leads) throw denied('Only channel leads can add people');
  let people = await staff(seat, list);
  if (room.teamId) {
    const inTeam = new Set((await TeamMember.find({ _id: { $in: people.map((u) => `${room.teamId}:${u}`) } }).lean()).map((m) => m.userId));
    // A guest may be in one channel without being in the whole team.
    const guests = new Set((await Member.find({ _id: { $in: people.map((u) => `${seat.cid}:${u}`) }, role: 'guest' }).lean()).map((m) => m.userId));
    people = people.filter((u) => inTeam.has(u) || guests.has(u));
    if (!people.length) throw bad(400, 'Add them to the team first');
  }
  const added = await addToRoom(room, people);
  if (added.length) await systemLine(room, seat.uid, `Added ${(await peopleMap(seat.cid, added)).map((p) => p.name).slice(0, 10).join(', ')}`);
  return { added: added.length };
}));

router.delete('/rooms/:id/people/:user', handle(async (req) => {
  const { seat } = req;
  const { room, leads } = await seat.room(str(req.params.id));
  const user = str(req.params.user);
  if (room.kind === 'direct' || (room.isMain && !room.teamId)) throw denied('Nobody can leave this chat');
  if (user !== seat.uid && !leads) throw denied('Only channel leads can remove people');
  const [who] = await peopleMap(seat.cid, [user]);
  if (await dropFromRoom(room, [user])) await systemLine(room, seat.uid, user === seat.uid ? 'Left' : `Removed ${who?.name || 'someone'}`);
}));

// ---------------------------------------------------------------- messages

router.get('/rooms/:id/messages', handle(async (req) => {
  const { seat } = req;
  const { room } = await seat.room(str(req.params.id));
  const parentId = str(req.query.parent) || null;
  const find = (filter, sort, n) => Message.find({ roomId: room._id, parentId, ...filter }).sort({ _id: sort }).limit(n).lean();
  const around = str(req.query.around);
  if (around) {
    const [older, newer] = await Promise.all([find({ _id: { $lte: around } }, -1, 25), find({ _id: { $gt: around } }, 1, 25)]);
    return pack([...older.reverse(), ...newer], seat, { more: older.length === 25, newer: newer.length === 25 });
  }
  const after = str(req.query.after);
  if (/^\d{20}$/.test(after)) {
    const rows = await find({ _id: { $gt: after } }, 1, 100);
    return pack(rows, seat, { newer: rows.length === 100 });
  }
  const rows = await find(before(req), -1, PAGE);
  return pack(rows.reverse(), seat, { more: rows.length === PAGE });
}));

router.post('/rooms/:id/messages', handle(async (req) => {
  const out = await sendMessage(req.seat, str(req.params.id), req.body || {});
  // A line such as /ticket goes to the app that has this command.
  if (str(req.body?.text).startsWith('/')) runCommand(req.seat, str(req.params.id), str(req.body.text, MAX_TEXT), `${req.protocol}://${req.get('host')}`).catch((err) => console.error('[work] command', err.message));
  return out;
}));
router.get('/commands', handle(async (req) => ({ commands: (await commandsIn(req.seat.cid)).map((c) => ({ name: c.name, about: c.about, hint: c.hint, app: c.app.name })) })));
router.post('/messages/:id/press', handle(async (req) => {
  const { m } = await message(req);
  await pressButton(req.seat, m, str(req.body?.button, 255), `${req.protocol}://${req.get('host')}`);
}));

router.post('/rooms/:id/read', handle(async (req) => {
  const { room, me } = await req.seat.room(str(req.params.id));
  const seq = Math.min(room.seq, Number.isInteger(req.body?.seq) ? req.body.seq : room.seq);
  // Marked unread by hand is the only way the number goes down.
  await RoomMember.updateOne({ _id: me._id }, req.body?.unread === true ? { $set: { read: Math.max(0, seq - 1) } } : { $max: { read: seq } });
  emitToUsers([req.seat.uid], { t: 'work.read', companyId: req.seat.cid, roomId: room._id, userId: req.seat.uid, read: req.body?.unread === true ? seq - 1 : seq });
  if (room.kind === 'direct') emitToUsers((await roomPeople(room._id)).filter((id) => id !== req.seat.uid), { t: 'work.read', companyId: req.seat.cid, roomId: room._id, userId: req.seat.uid, read: seq });
}));

router.get('/rooms/:id/pins', handle(async (req) => {
  const { room } = await req.seat.room(str(req.params.id));
  return pack(await Message.find({ roomId: room._id, pinnedBy: { $type: 'string' } }).sort({ _id: -1 }).limit(100).lean(), req.seat);
}));

async function message(req) {
  const m = await Message.findById(str(req.params.id)).lean();
  if (!m || m.companyId !== req.seat.cid || m.deleted) throw missing();
  return { m, ...(await req.seat.room(m.roomId)) };
}

router.patch('/messages/:id', handle(async (req) => {
  const { m } = await message(req);
  if (m.by !== req.seat.uid || ['system', 'meeting'].includes(m.kind)) throw denied('You can only edit your own messages');
  const text = clean(req.body?.text, MAX_TEXT);
  if (!text && !m.files?.length) throw bad(400, 'Write a message');
  await Message.updateOne({ _id: m._id }, { $set: { text, editedAt: new Date() } });
  await announceChange(m._id);
}));

router.delete('/messages/:id', handle(async (req) => {
  const { m, leads } = await message(req);
  if (m.by !== req.seat.uid && !leads) throw denied('You can only delete your own messages');
  if (m.by !== req.seat.uid) await req.seat.log('Deleted a message of someone else');
  await deleteMessage(m);
}));

router.post('/messages/:id/react', handle(async (req) => {
  const { m } = await message(req);
  const e = clean(req.body?.emoji, 16);
  if (!e || /[\w<>]/.test(e)) throw bad(400, 'Choose an emoji');
  const { uid } = req.seat;
  if (req.body?.on !== true) await Message.updateOne({ _id: m._id }, { $pull: { 'reactions.$[r].by': uid } }, { arrayFilters: [{ 'r.e': e }] });
  else {
    const hit = await Message.updateOne({ _id: m._id, 'reactions.e': e }, { $addToSet: { 'reactions.$.by': uid } });
    if (!hit.matchedCount) await Message.updateOne({ _id: m._id, 'reactions.e': { $ne: e }, 'reactions.29': { $exists: false } }, { $push: { reactions: { e, by: [uid] } } });
  }
  await announceChange(m._id);
  onWorkReaction(m, uid, e, req.body?.on === true).catch((err) => console.error('[work] reaction event', err.message));
}));

router.post('/messages/:id/pin', handle(async (req) => {
  const { m, room, leads } = await message(req);
  if (room.leadsOnly && !leads) throw denied('Only channel leads can pin here');
  const on = req.body?.on === true;
  if (on && room.pins >= 100) throw bad(409, 'This chat has the most pins it can have');
  const done = await Message.updateOne(
    { _id: m._id, pinnedBy: on ? { $exists: false } : { $exists: true } },
    on ? { $set: { pinnedBy: req.seat.uid } } : { $unset: { pinnedBy: 1 } },
  );
  if (!done.modifiedCount) return;
  await Room.updateOne({ _id: room._id }, { $inc: { pins: on ? 1 : -1 } });
  await announceChange(m._id);
  if (on) await systemLine(room, req.seat.uid, 'Pinned a message');
}));

router.post('/messages/:id/save', handle(async (req) => {
  const { m } = await message(req);
  const _id = `${req.seat.uid}:${m._id}`;
  if (req.body?.on !== true) await Saved.deleteOne({ _id });
  else await Saved.updateOne({ _id }, { $setOnInsert: { companyId: req.seat.cid, userId: req.seat.uid, messageId: m._id, roomId: m.roomId } }, { upsert: true });
}));

router.post('/messages/:id/confirm', handle(async (req) => {
  const { m } = await message(req);
  if (!m.confirm) throw missing();
  await Confirmed.updateOne({ _id: `${m._id}:${req.seat.uid}` }, { $setOnInsert: { messageId: m._id, userId: req.seat.uid } }, { upsert: true });
  await announceChange(m._id);
}));

/** Who confirmed and who has not yet. Only for the author and the people in charge. */
router.get('/messages/:id/confirm', handle(async (req) => {
  const { m, leads } = await message(req);
  if (m.by !== req.seat.uid && !leads) throw denied();
  const [did, all] = await Promise.all([Confirmed.find({ messageId: m._id }).limit(2000).lean(), roomPeople(m.roomId)]);
  const at = new Map(did.map((d) => [d.userId, d.createdAt]));
  const people = await peopleMap(req.seat.cid, all.filter((id) => id !== m.by).slice(0, 2000));
  return { people: people.map((p) => ({ ...p, at: at.get(p.id) || null })) };
}));

router.post('/messages/:id/vote', handle(async (req) => {
  const { m } = await message(req);
  if (!m.poll?.question) throw missing();
  if (req.body?.close === true) {
    if (m.by !== req.seat.uid) throw denied('Only the author can close the poll');
    await Message.updateOne({ _id: m._id }, { $set: { 'poll.closed': true } });
    return announceChange(m._id);
  }
  if (m.poll.closed) throw bad(409, 'This poll is closed');
  const n = req.body?.option;
  if (!Number.isInteger(n) || !m.poll.options[n]) throw bad(400, 'Choose an answer');
  const { uid } = req.seat;
  const had = m.poll.options[n].by.includes(uid);
  if (!m.poll.multi || had) await Message.updateOne({ _id: m._id }, { $pull: { [m.poll.multi ? `poll.options.${n}.by` : 'poll.options.$[].by']: uid } });
  if (!had) await Message.updateOne({ _id: m._id }, { $addToSet: { [`poll.options.${n}.by`]: uid } });
  await announceChange(m._id);
  return { message: (await views([await Message.findById(m._id).lean()], req.seat))[0] };
}));

// ---------------------------------------------------------------- activity, saved, later, search

router.get('/activity', handle(async (req) => {
  const { seat } = req;
  const rows = await Message.find({ companyId: seat.cid, tell: seat.uid, deleted: false, ...before(req) }).sort({ _id: -1 }).limit(PAGE).lean();
  const mine = new Set((await RoomMember.find({ _id: { $in: rows.map((m) => `${m.roomId}:${seat.uid}`) } }).lean()).map((m) => m.roomId));
  if (!req.query.before && rows.length) await Member.updateOne({ _id: seat.member._id }, { $max: { activityRead: rows[0]._id } });
  return pack(rows.filter((m) => mine.has(m.roomId)), seat, { next: rows.length === PAGE ? rows.at(-1)._id : null });
}));

router.get('/saved', handle(async (req) => {
  const { seat } = req;
  const at = when(Number(req.query.at)) || new Date(Date.now() + 1000);
  const marks = await Saved.find({ userId: seat.uid, companyId: seat.cid, createdAt: { $lt: at } }).sort({ createdAt: -1 }).limit(PAGE).lean();
  const mine = new Set((await RoomMember.find({ _id: { $in: marks.map((m) => `${m.roomId}:${seat.uid}`) } }).lean()).map((m) => m.roomId));
  const rows = new Map((await Message.find({ _id: { $in: marks.map((m) => m.messageId) } }).lean()).map((m) => [m._id, m]));
  return pack(marks.map((m) => rows.get(m.messageId)).filter((m) => m && mine.has(m.roomId)), seat, { next: marks.length === PAGE ? +marks.at(-1).createdAt : null });
}));

router.post('/rooms/:id/later', handle(async (req) => {
  const { seat } = req;
  const { room } = await seat.room(str(req.params.id));
  const at = when(req.body?.at);
  const text = clean(req.body?.text, MAX_TEXT);
  if (!text) throw bad(400, 'Write a message');
  if (!at || at < Date.now() + 30_000 || at > Date.now() + 120 * 86_400_000) throw bad(400, 'Choose a time within the next 120 days');
  if ((await Scheduled.countDocuments({ by: seat.uid, companyId: seat.cid })) >= 100) throw bad(409, 'You have the most scheduled messages you can have');
  await Scheduled.create({ _id: newId(), companyId: seat.cid, roomId: room._id, by: seat.uid, at, body: { text, mentions: ids(req.body?.mentions, 100) } });
}));
router.get('/later', handle(async (req) => {
  const rows = await Scheduled.find({ by: req.seat.uid, companyId: req.seat.cid }).sort({ at: 1 }).limit(100).lean();
  return { items: rows.map((r) => ({ id: r._id, roomId: r.roomId, text: r.body.text, at: r.at })) };
}));
router.delete('/later/:id', handle((req) => Scheduled.deleteOne({ _id: str(req.params.id), by: req.seat.uid }).then(() => null)));

router.get('/search', handle(async (req) => {
  const { seat } = req;
  const q = clean(req.query.q, 80);
  if (q.length < 2) return { messages: [], people: [], files: [], rooms: [] };
  const mine = (await RoomMember.find({ userId: seat.uid, companyId: seat.cid }).select('roomId').limit(2000).lean()).map((m) => m.roomId);
  const like = likeSafe(q);
  const words = q.split(/\s+/).map((w) => `"${w.replace(/["\\]/g, '')}"`).join(' ');
  const [rows, files, rooms, people] = await Promise.all([
    Message.find({ companyId: seat.cid, $text: { $search: words }, roomId: { $in: mine }, deleted: false }).sort({ _id: -1 }).limit(40).lean(),
    WorkFile.find({ companyId: seat.cid, state: 'ready', nameKey: { $regex: likeSafe(q.toLowerCase()) }, $or: [{ space: 'room', roomId: { $in: mine } }, ...(seat.isGuest ? [] : [{ space: 'library' }]), { space: 'mine', by: seat.uid }] }).sort({ _id: -1 }).limit(20).lean(),
    Room.find({ _id: { $in: mine }, name: { $regex: like, $options: 'i' } }).limit(20).lean(),
    Member.find({ companyId: seat.cid, active: true, nameKey: { $regex: `(^| )${likeSafe(keyOfName(q))}` }, ...(seat.isGuest ? { userId: { $in: await seat.seenByGuest() } } : {}) }).limit(20).lean(),
  ]);
  const out = await pack(rows, seat);
  return { messages: out.messages, names: out.people, files: await Promise.all(files.map(fileView)), rooms: rooms.map((r) => r._id), people: await Promise.all(people.map(person)) };
}));

// ---------------------------------------------------------------- tasks

const taskView = (t) => ({ id: t._id, title: t.title, note: t.note, by: t.by, assignee: t.assignee, due: t.due || null, priority: t.priority, state: t.state, roomId: t.roomId, messageId: t.messageId || null, createdAt: t.createdAt });

router.get('/tasks', handle(async (req) => {
  const { seat } = req;
  const filter = { companyId: seat.cid };
  if (req.query.roomId) {
    await seat.room(str(req.query.roomId));
    filter.roomId = str(req.query.roomId);
  } else filter[req.query.list === 'given' ? 'by' : 'assignee'] = seat.uid;
  if (req.query.list === 'given' && !req.query.roomId) filter.assignee = { $ne: seat.uid };
  const [open, done] = await Promise.all([
    Task.find({ ...filter, state: { $in: ['todo', 'doing'] } }).sort({ due: 1, _id: -1 }).limit(300).lean(),
    Task.find({ ...filter, state: 'done' }).sort({ doneAt: -1 }).limit(40).lean(),
  ]);
  open.sort((a, b) => (a.due ? +a.due : 9e15) - (b.due ? +b.due : 9e15));
  const rows = [...open, ...done];
  return { tasks: rows.map(taskView), people: await peopleMap(seat.cid, rows.flatMap((t) => [t.by, t.assignee])) };
}));

async function readTask(seat, b, old) {
  const set = {};
  if (b.title !== undefined || !old) {
    set.title = clean(b.title, 200);
    if (!set.title) throw bad(400, 'Enter what has to be done');
  }
  if (b.note !== undefined) set.note = clean(b.note, 2000);
  if (b.due !== undefined) Object.assign(set, { due: b.due ? when(b.due) : null, remindedAt: null });
  if (['low', 'normal', 'high'].includes(b.priority)) set.priority = b.priority;
  if (b.assignee !== undefined) {
    const [who] = await seat.colleagues([str(b.assignee)]);
    if (!who) throw bad(400, 'Choose who does it');
    set.assignee = who.userId;
  }
  if (['todo', 'doing', 'done'].includes(b.state)) Object.assign(set, { state: b.state, doneAt: b.state === 'done' ? new Date() : null });
  return set;
}

router.post('/tasks', handle(async (req) => {
  const { seat } = req;
  const b = req.body || {};
  const set = await readTask(seat, b);
  const roomId = str(b.roomId) || null;
  if (roomId) await seat.room(roomId);
  const t = (await Task.create({ _id: newId(), companyId: seat.cid, by: seat.uid, assignee: seat.uid, roomId, messageId: str(b.messageId) || undefined, ...set })).toObject();
  emitToUsers([t.assignee], { t: 'work.tasks', companyId: seat.cid });
  if (t.assignee !== seat.uid) {
    void push(seat.cid, [t.assignee], { title: seat.company.name, body: `${seat.member.name} gave you a task`, companyId: seat.cid }).catch(() => {});
  }
  return { task: taskView(t) };
}));

const taskOf = async (req) => {
  const t = await Task.findById(str(req.params.id)).lean();
  if (!t || t.companyId !== req.seat.cid) throw missing();
  if (![t.by, t.assignee].includes(req.seat.uid)) {
    if (!t.roomId) throw missing();
    await req.seat.room(t.roomId);
  }
  return t;
};
router.patch('/tasks/:id', handle(async (req) => {
  const t = await taskOf(req);
  await Task.updateOne({ _id: t._id }, { $set: await readTask(req.seat, req.body || {}, t) });
  const fresh = await Task.findById(t._id).lean();
  emitToUsers([t.by, t.assignee, fresh.assignee], { t: 'work.tasks', companyId: req.seat.cid });
  return { task: taskView(fresh) };
}));
router.delete('/tasks/:id', handle(async (req) => {
  const t = await taskOf(req);
  if (t.by !== req.seat.uid && !req.seat.isAdmin) throw denied('Only the person who made it can delete it');
  await Task.deleteOne({ _id: t._id });
  emitToUsers([t.by, t.assignee], { t: 'work.tasks', companyId: req.seat.cid });
}));

export default router;
