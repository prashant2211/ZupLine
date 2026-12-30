import { CopyObjectCommand } from '@aws-sdk/client-s3';
import { env } from '../../config/env.js';
import { Company, Confirmed, Member, Message, Room, RoomMember, Saved, Scheduled, Task, WorkFile } from '../../models/Work.js';
import { s3 } from '../media/s3.js';
import { notifyWorkPush } from '../push/fcm.js';
import { emitToUsers } from '../realtime.js';
import { isDuplicate, newId } from '../social/posts.js';
import { peopleMap, Seat } from './access.js';
import { bad, clean, denied, ids, missing, str } from './errors.js';
import { fileView, keyFor, removeFiles, sweepUploads, takeStorage } from './files.js';
import { tellRoom } from './live.js';

export const MAX_TEXT = 8000;
const quietly = (work) => work.catch((err) => console.error('[work]', err.message));

/** What a phone gets for a message. Votes of a secret poll are only counted, never named. */
async function view(m, files, uid) {
  const out = {
    id: m._id, roomId: m.roomId, seq: m.seq, by: m.by, kind: m.kind, text: m.text, parentId: m.parentId,
    replies: m.replies, lastReplyAt: m.lastReplyAt || null, mentions: m.mentions || [], everyone: m.everyone,
    urgent: m.urgent, confirm: m.confirm, reactions: (m.reactions || []).filter((r) => r.by.length),
    meetingId: m.meetingId || null, pinned: Boolean(m.pinnedBy), edited: Boolean(m.editedAt), deleted: m.deleted,
    createdAt: m.createdAt, clientId: m.clientId || null,
    ...(m.buttons?.length && !m.deleted ? { buttons: m.buttons.map((b) => ({ id: b.id, title: b.title, url: b.url || null, style: b.style || '' })) } : {}),
    files: (await Promise.all((m.files || []).map((id) => files.get(id)).filter(Boolean).map(fileView))),
  };
  if (m.poll?.question) {
    const secret = m.poll.secret;
    out.poll = {
      question: m.poll.question, multi: Boolean(m.poll.multi), secret: Boolean(secret), closed: Boolean(m.poll.closed),
      options: m.poll.options.map((o) => ({ text: o.text, votes: o.by.length, by: secret ? [] : o.by, ...(uid ? { mine: o.by.includes(uid) } : {}) })),
    };
  }
  return out;
}

export async function views(rows, seat) {
  const fileIds = rows.flatMap((m) => m.files || []);
  const uid = seat?.uid;
  const marks = rows.map((m) => `${m._id}:${uid}`);
  const wanting = rows.filter((m) => m.confirm).map((m) => m._id);
  const [files, confirmed, counts, saved] = await Promise.all([
    fileIds.length ? WorkFile.find({ _id: { $in: fileIds } }).lean() : [],
    uid && wanting.length ? Confirmed.find({ _id: { $in: marks } }).lean() : [],
    wanting.length ? Confirmed.aggregate([{ $match: { messageId: { $in: wanting } } }, { $group: { _id: '$messageId', n: { $sum: 1 } } }]) : [],
    uid ? Saved.find({ _id: { $in: rows.map((m) => `${uid}:${m._id}`) } }).select('messageId').lean() : [],
  ]);
  const byId = new Map(files.map((f) => [f._id, f]));
  const did = new Set(confirmed.map((c) => c.messageId));
  const count = new Map(counts.map((c) => [c._id, c.n]));
  const kept = new Set(saved.map((s) => s.messageId));
  return Promise.all(
    rows.map(async (m) => ({
      ...(await view(m, byId, uid)),
      ...(m.confirm ? { confirms: count.get(m._id) || 0, confirmed: did.has(m._id) } : {}),
      ...(uid ? { saved: kept.has(m._id) } : {}),
    })),
  );
}

/** Messages with the names they mention, ready to send. */
export async function pack(rows, seat, extra = {}) {
  const people = await peopleMap(seat.cid, rows.flatMap((m) => [m.by, ...(m.mentions || []), ...(m.reactions || []).flatMap((r) => r.by)]));
  return { messages: await views(rows, seat), people, ...extra };
}

/** Tells the room that a message changed. Personal marks (saved, voted) stay as the phone has them. */
export async function announceChange(id) {
  const m = await Message.findById(id).lean();
  if (m) await tellRoom(m.roomId, { t: 'work.changed', companyId: m.companyId, message: (await views([m]))[0] });
}

// ---------------------------------------------------------------- sending

/** A file from another place in Work is copied, so each room keeps its own. */
async function takeFiles(seat, room, fileIds) {
  if (fileIds.length > 20) throw bad(400, 'Send up to 20 files at once');
  const rows = await WorkFile.find({ _id: { $in: fileIds }, companyId: seat.cid, state: 'ready' }).lean();
  if (rows.length !== fileIds.length) throw bad(400, 'A file is missing. Add it again');
  const out = [];
  for (const id of fileIds) {
    const f = rows.find((r) => r._id === id);
    await openFile(seat, f);
    if (f.space === 'room' && f.roomId === room._id) {
      out.push(id);
      continue;
    }
    await takeStorage(seat.cid, f.size);
    const key = keyFor(seat.cid, { space: 'room', roomId: room._id, type: f.type, name: f.name });
    await s3.send(new CopyObjectCommand({ Bucket: env.aws.bucket, Key: key, CopySource: `${env.aws.bucket}/${f.key}` }));
    const _id = newId();
    await WorkFile.create({ _id, companyId: seat.cid, space: 'room', roomId: room._id, name: f.name, nameKey: f.nameKey, mime: f.mime, type: f.type, size: f.size, ms: f.ms, key, by: seat.uid, state: 'ready' });
    out.push(_id);
  }
  return out;
}

/** May this person open this file? */
export async function openFile(seat, file) {
  if (!file || file.companyId !== seat.cid) throw missing();
  if (file.space === 'mine' && file.by !== seat.uid) throw missing();
  if (file.space === 'library' && seat.isGuest) throw missing();
  if (file.space === 'room') await seat.room(file.roomId);
  return file;
}

const DIGEST = { text: (t) => t, file: () => 'Sent a file', voice: () => 'Voice message', poll: () => 'Poll', meeting: (t) => t, system: (t) => t };

async function save(room, fields) {
  const _id = newId();
  const inThread = Boolean(fields.parentId);
  const digest = (fields.text || DIGEST[fields.kind || 'text']('')).slice(0, 140);
  const now = new Date();
  const fresh = await Room.findOneAndUpdate(
    { _id: room._id },
    inThread ? { $set: { lastAt: room.lastAt || now } } : { $inc: { seq: 1 }, $set: { lastAt: now, last: { by: fields.by, name: fields.byName || '', text: digest } } },
    { new: true },
  ).lean();
  if (!fresh) throw missing();
  const { byName, ...row } = fields;
  return (await Message.create({ _id, companyId: room.companyId, roomId: room._id, seq: fresh.seq, ...row })).toObject();
}

export async function sendMessage(seat, roomId, body) {
  const { room, me, leads } = await seat.room(roomId);
  if (room.archived) throw denied('This channel is archived');
  const parentId = str(body.parentId) || null;
  if (room.leadsOnly && !leads && !parentId) throw denied('Only channel leads can post here');
  const clientId = str(body.clientId, 64) || undefined;
  const text = clean(body.text, MAX_TEXT);
  const poll = body.poll && typeof body.poll === 'object' ? readPoll(body.poll) : undefined;
  const wanted = ids(body.files, 21);
  if (!text && !poll && !wanted.length) throw bad(400, 'Write a message');
  if (clientId) {
    // Sent again after a lost answer: give back the first one.
    const old = await Message.findOne({ roomId, by: seat.uid, clientId }).lean();
    if (old) return pack([old], seat);
  }
  let tell = [];
  let parent = null;
  if (parentId) {
    parent = await Message.findOne({ _id: parentId, roomId, parentId: null, deleted: false }).lean();
    if (!parent) throw missing();
    const authors = await Message.distinct('by', { roomId, parentId });
    tell = [parent.by, ...authors];
  }
  const named = ids(body.mentions, 100).filter((id) => id !== seat.uid);
  const inRoom = named.length ? (await RoomMember.find({ _id: { $in: named.map((u) => `${roomId}:${u}`) } }).select('userId').lean()).map((m) => m.userId) : [];
  tell = [...new Set([...tell, ...inRoom])].filter((id) => id !== seat.uid).slice(0, 200);
  const files = await takeFiles(seat, room, wanted);
  const loud = room.kind !== 'channel' || leads;
  let row;
  try {
    row = await save(room, {
      by: seat.uid, byName: seat.member.name, text, parentId, clientId, poll,
      kind: poll ? 'poll' : files.length ? (body.voice === true ? 'voice' : 'file') : 'text',
      files: files.length ? files : undefined,
      mentions: inRoom.length ? inRoom : undefined,
      tell: tell.length ? tell : undefined,
      everyone: body.everyone === true && loud,
      urgent: body.urgent === true && loud,
      confirm: body.confirm === true && !parentId,
      // Only the server makes a seat for an app, so a phone cannot send buttons.
      buttons: seat.isApp && body.buttons?.length ? body.buttons : undefined,
    });
  } catch (err) {
    if (!isDuplicate(err)) throw err;
    return pack([await Message.findOne({ roomId, by: seat.uid, clientId }).lean()], seat);
  }
  if (parent) {
    await Message.updateOne({ _id: parent._id }, { $inc: { replies: 1 }, $set: { lastReplyAt: row.createdAt } });
    void quietly(announceChange(parent._id));
  } else {
    await RoomMember.updateOne({ _id: me._id }, { $max: { read: row.seq } });
    await RoomMember.updateMany({ roomId, hidden: true }, { $set: { hidden: false } });
  }
  void quietly(deliver(seat, room, row));
  void quietly(import('../platform/workApps.js').then((m) => m.onWorkMessage(seat.cid, room, row)));
  return pack([row], seat);
}

function readPoll(p) {
  const question = clean(p.question, 300);
  const options = [...new Set((Array.isArray(p.options) ? p.options : []).map((o) => clean(o, 120)).filter(Boolean))].slice(0, 12);
  if (!question || options.length < 2) throw bad(400, 'A poll needs a question and at least two answers');
  return { question, options: options.map((text) => ({ text, by: [] })), multi: p.multi === true, secret: p.secret === true, closed: false };
}

async function deliver(seat, room, row) {
  const people = await RoomMember.find({ roomId: room._id }).select('userId muted').lean();
  const others = people.filter((p) => p.userId !== seat.uid);
  const [message] = await views([row]);
  const [author] = await peopleMap(seat.cid, [seat.uid]);
  const wide = room.kind !== 'channel' || row.everyone || row.urgent;
  const told = new Set(row.tell || []);
  const loud = others.filter((p) => row.urgent || told.has(p.userId) || (wide && !row.parentId && !p.muted)).map((p) => p.userId);
  const event = { t: 'work.message', companyId: seat.cid, roomId: room._id, message, people: [author] };
  const loudSet = new Set(loud);
  emitToUsers(loud, { ...event, loud: true });
  emitToUsers(people.map((p) => p.userId).filter((id) => !loudSet.has(id)), event);
  const where = room.kind === 'direct' ? '' : ` in ${room.kind === 'channel' ? '#' : ''}${room.name || 'a group'}`;
  const verb = row.urgent ? 'sent an urgent message' : row.mentions?.length || row.everyone ? 'mentioned you' : row.parentId ? 'replied in a thread' : 'sent a message';
  const direct = new Set(row.mentions || []);
  const line = (v) => ({ title: seat.company.name, body: `${seat.member.name} ${v}${where}`, companyId: seat.cid, roomId: room._id });
  const named = row.urgent || row.everyone ? loud : loud.filter((id) => direct.has(id));
  const rest = loud.filter((id) => !named.includes(id));
  await push(seat.cid, named, line(verb), row.urgent);
  await push(seat.cid, rest, line(row.parentId ? 'replied in a thread' : 'sent a message'), row.urgent);
}

const minutesNow = (offset) => {
  const d = new Date(Date.now() + offset * 60_000);
  return { minute: d.getUTCHours() * 60 + d.getUTCMinutes(), day: d.getUTCDay() };
};

/** Do not disturb, and hours set by the person. Urgent messages always come through. */
export function canDisturb(m) {
  if (m.presence === 'dnd') return false;
  if (!m.hours?.on) return true;
  const { minute, day } = minutesNow(m.hours.offset ?? 330);
  const inside = m.hours.from <= m.hours.to ? minute >= m.hours.from && minute < m.hours.to : minute >= m.hours.from || minute < m.hours.to;
  return inside && (m.hours.days || []).includes(day);
}

export async function push(companyId, userIds, note, urgent = false) {
  for (let i = 0; i < userIds.length; i += 500) {
    const rows = await Member.find({ _id: { $in: userIds.slice(i, i + 500).map((u) => `${companyId}:${u}`) }, active: true }).select('userId presence hours').lean();
    const to = rows.filter((m) => urgent || (note.ring ? m.presence !== 'dnd' : canDisturb(m))).map((m) => m.userId);
    if (to.length) await notifyWorkPush(to, note);
  }
}

/** A line written by Work itself, for example "Asha added Dev". */
export async function systemLine(room, by, text, extra = {}) {
  const row = await save(room, { by, kind: 'system', text, ...extra });
  await RoomMember.updateOne({ _id: `${room._id}:${by}` }, { $max: { read: row.seq } });
  await tellRoom(room._id, { t: 'work.message', companyId: room.companyId, message: (await views([row]))[0], people: await peopleMap(room.companyId, [by]) });
  return row;
}

export async function deleteMessage(m) {
  const done = await Message.updateOne(
    { _id: m._id, deleted: false },
    { $set: { deleted: true, text: '', reactions: [], urgent: false, confirm: false, everyone: false }, $unset: { files: 1, poll: 1, mentions: 1, tell: 1, pinnedBy: 1 } },
  );
  if (!done.modifiedCount) return;
  if (m.pinnedBy) await Room.updateOne({ _id: m.roomId }, { $inc: { pins: -1 } });
  if (m.files?.length) await removeFiles(await WorkFile.find({ _id: { $in: m.files } }).lean());
  await Promise.all([Saved.deleteMany({ messageId: m._id }), Confirmed.deleteMany({ messageId: m._id })]);
  const room = await Room.findById(m.roomId).lean();
  if (room?.seq === m.seq && !m.parentId) await Room.updateOne({ _id: room._id }, { $set: { 'last.text': 'Message deleted' } });
  await announceChange(m._id);
}

// ---------------------------------------------------------------- work that runs by itself

async function sendScheduled() {
  for (;;) {
    // Taking the row first means two servers can never send the same message twice.
    const job = await Scheduled.findOneAndUpdate(
      { at: { $lte: new Date() }, $or: [{ takenAt: null }, { takenAt: { $lt: new Date(Date.now() - 300_000) } }] },
      { $set: { takenAt: new Date() } },
      { new: true, sort: { at: 1 } },
    ).lean();
    if (!job) return;
    try {
      await sendMessage(await Seat.find(job.companyId, job.by), job.roomId, { ...job.body, clientId: `later-${job._id}` });
    } catch (err) {
      if (!err.status) throw err; // The database is away: it is tried again in five minutes.
      emitToUsers([job.by], { t: 'work.notice', companyId: job.companyId, text: `A scheduled message was not sent: ${err.message}` });
    }
    await Scheduled.deleteOne({ _id: job._id });
  }
}

async function remindTasks() {
  for (;;) {
    const task = await Task.findOneAndUpdate(
      { due: { $lte: new Date() }, state: { $in: ['todo', 'doing'] }, remindedAt: null },
      { $set: { remindedAt: new Date() } },
      { new: true },
    ).lean();
    if (!task) return;
    const company = await Company.findById(task.companyId).select('name').lean();
    await push(task.companyId, [task.assignee], { title: company?.name || 'Work', body: 'A task is due now', companyId: task.companyId });
    emitToUsers([task.assignee], { t: 'work.tasks', companyId: task.companyId });
  }
}

/** Removes messages and files older than the company asked to keep. */
async function applyRetention() {
  for (const c of await Company.find({ 'policy.retentionDays': { $gt: 0 } }).select('policy').lean()) {
    const old = new Date(Date.now() - c.policy.retentionDays * 86_400_000);
    for (;;) {
      const rows = await Message.find({ companyId: c._id, createdAt: { $lt: old } }).sort({ _id: 1 }).limit(500).lean();
      if (!rows.length) break;
      const fileIds = rows.flatMap((m) => m.files || []);
      if (fileIds.length) await removeFiles(await WorkFile.find({ _id: { $in: fileIds } }).lean());
      const list = rows.map((m) => m._id);
      for (const m of rows.filter((x) => x.pinnedBy)) await Room.updateOne({ _id: m.roomId }, { $inc: { pins: -1 } });
      await Promise.all([Message.deleteMany({ _id: { $in: list } }), Saved.deleteMany({ messageId: { $in: list } }), Confirmed.deleteMany({ messageId: { $in: list } })]);
    }
  }
}

export function startWork(remindMeetings) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    for (const job of [sendScheduled, remindTasks, remindMeetings]) await quietly(job());
    busy = false;
  }, 15_000).unref();
  const daily = async () => {
    await quietly(sweepUploads());
    await quietly(applyRetention());
  };
  setInterval(daily, 6 * 3_600_000).unref();
  setTimeout(daily, 60_000).unref();
}
