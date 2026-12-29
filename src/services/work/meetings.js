import {
  AccessToken, EgressClient, EgressStatus, EncodedFileOutput, EncodedFileType, EncodingOptionsPreset,
  RoomServiceClient, S3Upload, TrackSource, WebhookReceiver,
} from 'livekit-server-sdk';
import { env } from '../../config/env.js';
import { Attendance, Company, Meeting, Room, RoomMember, WorkFile } from '../../models/Work.js';
import { emitToUsers } from '../realtime.js';
import { newId } from '../social/posts.js';
import { addToRoom } from './access.js';
import { bad, denied, missing } from './errors.js';
import { roomPeople, tellRoom } from './live.js';
import { push, systemLine } from './messages.js';

/** LiveKit's number for a real person, as opposed to the recorder. */
const PERSON = 0;

/**
 * Meetings and calls in Work. LiveKit carries sound and video: each phone sends once and the
 * server passes it on, which is what makes more than a handful of people possible.
 */
const { key, secret, host, publicUrl, maxPeople, maxTotal, recording } = env.meet;
export const meetReady = () => Boolean(key && secret);
export const canRecord = () => meetReady() && recording;
const rooms = meetReady() ? new RoomServiceClient(host, key, secret) : null;
const egress = meetReady() ? new EgressClient(host, key, secret) : null;
const hooks = meetReady() ? new WebhookReceiver(key, secret) : null;
const MAX_RECORDINGS = Number(process.env.MEETING_MAX_RECORDINGS || 1);
const REMIND_MS = 10 * 60_000;

function need() {
  if (!meetReady()) throw bad(503, 'Meetings are not switched on yet on the server');
}

export const isHost = (seat, m) => m.hostId === seat.uid || (m.cohosts || []).includes(seat.uid) || seat.isAdmin;

export function meetingView(m, seat) {
  return {
    id: m._id, roomId: m.roomId, kind: m.kind, title: m.title, agenda: m.agenda, hostId: m.hostId, cohosts: m.cohosts || [],
    startsAt: m.startsAt || null, nextAt: m.nextAt || null, minutes: m.minutes, repeat: m.repeat, video: m.video,
    waiting: m.waiting, locked: m.locked, muteOnEntry: m.muteOnEntry, memberShare: m.memberShare, live: m.live,
    startedAt: m.startedAt || null, endedAt: m.endedAt || null, recording: Boolean(m.egressId), notes: m.notes, cancelled: m.cancelled,
    host: isHost(seat, m), canRecord: canRecord() && seat.company.policy?.recording !== false && (isHost(seat, m) || m.kind === 'call'),
    knocking: isHost(seat, m) ? m.knocking || [] : [],
  };
}

/** Next start after `after`, on the host's own calendar. */
export function nextTime({ startsAt, repeat, offset = 330 }, after) {
  if (!startsAt) return null;
  if (repeat === 'none' || !repeat) return startsAt >= after ? startsAt : null;
  const shift = offset * 60_000;
  const first = new Date(+startsAt + shift);
  const day = first.getUTCDate();
  for (let i = 0; i < 4000; i++) {
    const d = new Date(first);
    if (repeat === 'monthly') {
      d.setUTCDate(1);
      d.setUTCMonth(first.getUTCMonth() + i);
      d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
    } else {
      d.setUTCDate(day + i * (repeat === 'weekly' ? 7 : 1));
      if (repeat === 'weekdays' && [0, 6].includes(d.getUTCDay())) continue;
    }
    const real = new Date(+d - shift);
    if (real >= after) return real;
  }
  return null;
}

/** The meeting, if this person may know about it. Meeting rooms are open to everyone but guests. */
export async function findMeeting(seat, id) {
  const m = await Meeting.findById(id).lean();
  if (!m || m.companyId !== seat.cid) throw missing();
  if (!(await RoomMember.exists({ _id: `${m.roomId}:${seat.uid}` }))) {
    if (m.kind !== 'space' || seat.isGuest) throw missing();
    await addToRoom(await Room.findById(m.roomId).lean(), [seat.uid]);
  }
  return m;
}

const tellMeeting = (m, seatless = {}) => tellRoom(m.roomId, { t: 'work.meeting', companyId: m.companyId, meetingId: m._id, ...seatless });

// ---------------------------------------------------------------- joining

export async function joinMeeting(seat, id) {
  need();
  let m = await findMeeting(seat, id);
  if (m.cancelled) throw bad(410, 'This meeting was cancelled');
  if (m.kind === 'call' && m.endedAt) throw bad(410, 'This call has ended');
  const mine = isHost(seat, m);
  if ((m.removed || []).includes(seat.uid) && !mine) throw denied('The host removed you from this meeting');
  if (m.locked && !mine && !(m.admitted || []).includes(seat.uid)) throw denied('The host locked this meeting');
  if (m.waiting && !mine && !(m.admitted || []).includes(seat.uid)) {
    await Meeting.updateOne({ _id: id }, { $addToSet: { knocking: seat.uid } });
    emitToUsers([m.hostId, ...(m.cohosts || [])], { t: 'work.knock', companyId: seat.cid, meetingId: id, userId: seat.uid, name: seat.member.name });
    return { wait: true, meeting: meetingView(m, seat) };
  }
  const open = await rooms.listRooms().catch(() => {
    throw bad(503, 'The meeting server does not answer. Try again in a minute');
  });
  const here = open.find((r) => r.name === id)?.numParticipants || 0;
  if (here >= maxPeople) throw bad(409, `This meeting is full (${maxPeople} people)`);
  if (open.reduce((n, r) => n + r.numParticipants, 0) >= maxTotal) throw bad(503, 'All meeting places are in use right now. Try again soon');
  await rooms.createRoom({ name: id, emptyTimeout: 120, departureTimeout: 30, maxParticipants: maxPeople });
  const started = await Meeting.findOneAndUpdate(
    { _id: id, live: false },
    { $set: { live: true, startedAt: new Date(), endedAt: null } },
    { new: true },
  ).lean();
  if (started) {
    m = started;
    void tellMeeting(m, { live: true });
  }
  const token = new AccessToken(key, secret, { identity: seat.uid, name: seat.member.name, ttl: '6h' });
  const sources = [TrackSource.CAMERA, TrackSource.MICROPHONE];
  if (m.memberShare || mine) sources.push(TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO);
  token.addGrant({ room: id, roomJoin: true, canPublish: true, canPublishSources: sources, canSubscribe: true, canPublishData: true, canUpdateOwnMetadata: true });
  return { url: publicUrl || '/ws/meet', token: await token.toJwt(), meeting: meetingView(m, seat) };
}

/** Starts a call in a room, or joins the one already going on there. */
export async function startCall(seat, roomId, { video }) {
  need();
  const { room } = await seat.room(roomId);
  const going = await Meeting.findOne({ roomId, live: true, kind: 'call' }).lean();
  if (going) return joinMeeting(seat, going._id);
  const _id = newId();
  const title = room.kind === 'direct' ? 'Call' : room.name || 'Group call';
  await Meeting.create({ _id, companyId: seat.cid, roomId, kind: 'call', title, hostId: seat.uid, video: video === true, memberShare: true });
  const joined = await joinMeeting(seat, _id);
  await systemLine(room, seat.uid, video ? 'Started a video call' : 'Started a voice call', { kind: 'meeting', meetingId: _id });
  const others = (await roomPeople(roomId)).filter((id) => id !== seat.uid);
  // A whole channel is not rung: people see the call there and join if they like.
  if (room.kind !== 'channel' && others.length <= 50) {
    const ring = { t: 'work.ring', companyId: seat.cid, company: seat.company.name, roomId, meetingId: _id, from: seat.uid, name: seat.member.name, group: room.kind === 'direct' ? '' : title, video: video === true };
    emitToUsers(others, ring);
    void push(seat.cid, others, { title: `${seat.member.name} is calling`, body: `${video ? 'Video' : 'Voice'} call · ${seat.company.name}`, companyId: seat.cid, roomId, meetingId: _id, ring: true })
      .catch((err) => console.error('[work] ring failed', err.message));
  }
  return joined;
}

export async function declineCall(seat, id) {
  const m = await findMeeting(seat, id);
  emitToUsers([seat.uid], { t: 'work.ring_end', meetingId: id });
  const room = await Room.findById(m.roomId).select('kind').lean();
  emitToUsers([m.hostId], { t: 'work.declined', companyId: seat.cid, meetingId: id, userId: seat.uid, name: seat.member.name, last: room?.kind === 'direct' });
}

// ---------------------------------------------------------------- host controls

const muteTracks = async (id, userId, source) => {
  const p = await rooms.getParticipant(id, userId).catch(() => null);
  for (const t of p?.tracks || []) if (t.source === source && !t.muted) await rooms.mutePublishedTrack(id, userId, t.sid, true);
};

export async function control(seat, id, { action, userId, on }) {
  need();
  const m = await findMeeting(seat, id);
  const recordingAction = ['record', 'stopRecord'].includes(action);
  if (!isHost(seat, m) && !(recordingAction && m.kind === 'call')) throw denied('Only the host can do this');
  const update = (change) => Meeting.updateOne({ _id: id }, change);
  switch (action) {
    case 'mute':
      await muteTracks(id, userId, TrackSource.MICROPHONE);
      break;
    case 'stopVideo':
      await muteTracks(id, userId, TrackSource.CAMERA);
      break;
    case 'stopShare':
      await muteTracks(id, userId, TrackSource.SCREEN_SHARE);
      break;
    case 'muteAll':
      for (const p of await rooms.listParticipants(id)) {
        if (p.identity !== seat.uid && p.kind === PERSON) await muteTracks(id, p.identity, TrackSource.MICROPHONE);
      }
      break;
    case 'remove':
      if (userId === m.hostId) throw denied('The host cannot be removed');
      await update({ $addToSet: { removed: userId }, $pull: { admitted: userId, cohosts: userId } });
      await rooms.removeParticipant(id, userId).catch(() => {});
      break;
    case 'admit': {
      const all = userId === '*' ? m.knocking || [] : [userId];
      await update({ $addToSet: { admitted: { $each: all } }, $pull: { knocking: { $in: all }, removed: { $in: all } } });
      emitToUsers(all, { t: 'work.admitted', companyId: seat.cid, meetingId: id });
      break;
    }
    case 'deny':
      await update({ $pull: { knocking: userId } });
      emitToUsers([userId], { t: 'work.refused', companyId: seat.cid, meetingId: id });
      break;
    case 'lock':
      await update({ $set: { locked: on === true } });
      break;
    case 'waiting':
      await update({ $set: { waiting: on === true } });
      break;
    case 'memberShare':
      await update({ $set: { memberShare: on === true } });
      for (const p of await rooms.listParticipants(id)) {
        if (p.kind !== PERSON || p.identity === m.hostId || (m.cohosts || []).includes(p.identity)) continue;
        const sources = [TrackSource.CAMERA, TrackSource.MICROPHONE, ...(on ? [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO] : [])];
        await rooms.updateParticipant(id, p.identity, { permission: { ...p.permission, canPublishSources: sources } });
      }
      break;
    case 'cohost':
      if (m.hostId !== seat.uid && !seat.isAdmin) throw denied('Only the host can do this');
      await update(on ? { $addToSet: { cohosts: userId } } : { $pull: { cohosts: userId } });
      break;
    case 'record':
      await startRecording(seat, m);
      break;
    case 'stopRecord':
      if (m.egressId) await egress.stopEgress(m.egressId).catch(() => update({ $unset: { egressId: 1 } }));
      break;
    case 'end':
      await rooms.deleteRoom(id).catch(() => {});
      await finishMeeting(id);
      break;
    default:
      throw bad(400, 'Unknown action');
  }
  const fresh = await Meeting.findById(id).lean();
  await tellMeeting(fresh, { live: fresh.live });
  return { meeting: meetingView(fresh, seat) };
}

async function startRecording(seat, m) {
  if (!canRecord()) throw bad(503, 'Recording is not switched on yet on the server');
  if (seat.company.policy?.recording === false) throw denied('Your company does not allow recording');
  if (!m.live) throw bad(409, 'Start the meeting first');
  if (m.egressId) throw bad(409, 'This is already being recorded');
  if ((await Meeting.countDocuments({ live: true, egressId: { $type: 'string' } })) >= MAX_RECORDINGS) throw bad(503, 'Another meeting is being recorded right now. Try again later');
  const Key = `work/${m.companyId}/meetings/${m._id}/recordings/${newId()}.${m.video ? 'mp4' : 'ogg'}`;
  const output = new EncodedFileOutput({
    fileType: m.video ? EncodedFileType.MP4 : EncodedFileType.OGG,
    filepath: Key,
    disableManifest: true,
    output: {
      case: 's3',
      value: new S3Upload({
        accessKey: env.aws.accessKeyId, secret: env.aws.secretAccessKey, region: env.aws.region, bucket: env.aws.bucket,
        ...(process.env.AWS_ENDPOINT_URL_S3 ? { endpoint: process.env.AWS_ENDPOINT_URL_S3, forcePathStyle: true } : {}),
      }),
    },
  });
  let info;
  try {
    info = await egress.startRoomCompositeEgress(m._id, output, { layout: 'speaker', audioOnly: !m.video, encodingOptions: EncodingOptionsPreset.H264_720P_30 });
  } catch (err) {
    console.error('[work] recording failed to start', err.message);
    throw bad(503, 'Recording could not start. Try again in a minute');
  }
  await Meeting.updateOne({ _id: m._id }, { $set: { egressId: info.egressId, recordingBy: seat.uid, recordingKey: Key, recordingStartedAt: new Date() } });
  await systemLine(await Room.findById(m.roomId).lean(), seat.uid, 'Started recording');
}

// ---------------------------------------------------------------- what LiveKit reports

export async function onHook(body, auth) {
  if (!hooks) throw missing();
  const ev = await hooks.receive(body, auth);
  const id = ev.room?.name || ev.egressInfo?.roomName;
  if (!id) return;
  const p = ev.participant;
  const real = p && p.kind === PERSON;
  if (ev.event === 'participant_joined' && real) {
    const m = await Meeting.findById(id).lean();
    if (!m) return;
    await Attendance.updateOne(
      { _id: `${id}:${p.sid}` },
      { $setOnInsert: { companyId: m.companyId, meetingId: id, userId: p.identity, name: p.name, joinedAt: new Date() } },
      { upsert: true },
    );
    emitToUsers([p.identity], { t: 'work.ring_end', meetingId: id });
  } else if (ev.event === 'participant_left' && real) {
    await Attendance.updateOne({ _id: `${id}:${p.sid}` }, { $set: { leftAt: new Date() } });
    const m = await Meeting.findById(id).lean();
    // Nobody is left, so the other phones must stop ringing. With two people, one hanging up ends the call.
    const enough = m?.roomId?.includes('.d.') ? 2 : 1;
    if (m?.kind === 'call' && m.live && (await rooms.listParticipants(id).catch(() => [])).filter((x) => x.kind === PERSON).length < enough) {
      await rooms.deleteRoom(id).catch(() => {});
      await finishMeeting(id);
    }
  } else if (ev.event === 'room_finished') {
    await finishMeeting(id);
  } else if (ev.event === 'egress_ended') {
    await keepRecording(id, ev.egressInfo);
  }
}

function lasted(ms) {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return `${Math.max(1, Math.round(ms / 1000))} sec`;
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

export async function finishMeeting(id) {
  const now = new Date();
  const m = await Meeting.findOneAndUpdate({ _id: id, live: true }, { $set: { live: false, endedAt: now, knocking: [], admitted: [], removed: [], locked: false } }, { new: true }).lean();
  if (!m) return;
  await Attendance.updateMany({ meetingId: id, leftAt: null }, { $set: { leftAt: now } });
  const people = await Attendance.distinct('userId', { meetingId: id, joinedAt: { $gte: new Date(+m.startedAt - 5000) } });
  const room = await Room.findById(m.roomId).lean();
  const missed = m.kind === 'call' && people.length < 2;
  const what = m.kind === 'call' ? 'Call' : 'Meeting';
  if (room) await systemLine(room, m.hostId, missed ? 'Nobody answered the call' : `${what} ended · ${lasted(now - m.startedAt)} · ${people.length} ${people.length === 1 ? 'person' : 'people'}`);
  await tellRoom(m.roomId, { t: 'work.ring_end', companyId: m.companyId, meetingId: id });
  await tellMeeting(m, { live: false });
}

async function keepRecording(id, info) {
  const m = await Meeting.findOneAndUpdate({ _id: id, egressId: info.egressId }, { $unset: { egressId: 1, recordingKey: 1, recordingBy: 1, recordingStartedAt: 1 } }).lean();
  if (!m) return;
  const file = info.fileResults?.[0];
  const size = Number(file?.size || 0);
  const room = await Room.findById(m.roomId).lean();
  if (info.status !== EgressStatus.EGRESS_COMPLETE || !size) {
    console.error('[work] recording lost', id, info.error);
    if (room) await systemLine(room, m.recordingBy, 'The recording could not be saved');
    return;
  }
  const at = new Date(+m.recordingStartedAt + (m.offset ?? 330) * 60_000).toISOString().slice(0, 16).replace('T', ' ').replace(':', '.');
  const name = `Recording - ${m.title} - ${at}.${m.recordingKey.split('.').pop()}`;
  const _id = newId();
  await WorkFile.create({
    _id, companyId: m.companyId, space: 'room', roomId: m.roomId, name, nameKey: name.toLowerCase(), mime: m.video ? 'video/mp4' : 'audio/ogg',
    type: 'recordings', size, key: m.recordingKey, by: m.recordingBy, ms: Math.round(Number(file.duration || 0) / 1e6), state: 'ready',
  });
  await Company.updateOne({ _id: m.companyId }, { $inc: { storage: size } });
  if (room) await systemLine(room, m.recordingBy, `Recording of ${m.title}`, { kind: 'file', files: [_id] });
  await tellMeeting(m, { live: m.live });
}

/** Reminders ten minutes before, the next date of repeating meetings, and calls LiveKit forgot. */
let sweptAt = 0;
export async function remindMeetings() {
  const now = Date.now();
  for (;;) {
    const m = await Meeting.findOneAndUpdate(
      { nextAt: { $gt: new Date(now - 60_000), $lte: new Date(now + REMIND_MS) }, cancelled: false, live: false, $expr: { $ne: ['$remindedFor', '$nextAt'] } },
      [{ $set: { remindedFor: '$nextAt' } }],
      { new: true },
    ).lean();
    if (!m) break;
    const company = await Company.findById(m.companyId).select('name').lean();
    const mins = Math.max(0, Math.round((m.nextAt - now) / 60_000));
    const people = await roomPeople(m.roomId);
    const body = mins ? `${m.title} starts in ${mins} min` : `${m.title} starts now`;
    emitToUsers(people, { t: 'work.reminder', companyId: m.companyId, meetingId: m._id, text: body });
    await push(m.companyId, people, { title: company?.name || 'Work', body, companyId: m.companyId, roomId: m.roomId, meetingId: m._id });
  }
  for (const m of await Meeting.find({ nextAt: { $lt: new Date(now - 60_000) }, live: false }).limit(200).lean()) {
    if (+m.nextAt + m.minutes * 60_000 > now) continue;
    await Meeting.updateOne({ _id: m._id }, { $set: { nextAt: m.repeat === 'none' ? null : nextTime(m, new Date(now)) } });
  }
  if (!meetReady() || now - sweptAt < 60_000) return;
  sweptAt = now;
  const live = await Meeting.find({ live: true, startedAt: { $lt: new Date(now - 180_000) } }).select('_id').lean();
  if (!live.length) return;
  const open = new Set((await rooms.listRooms()).map((r) => r.name));
  for (const m of live) if (!open.has(m._id)) await finishMeeting(m._id);
}
