import { Audit, Company, Invite, Member, Room, RoomMember, Task, Team, TeamMember } from '../../models/Work.js';
import { isAtWork, emitToUsers } from '../realtime.js';
import { isDuplicate, newId } from '../social/posts.js';
import { bad, denied, missing } from './errors.js';
import { pictureLink } from './files.js';

/**
 * The only place that decides who may do what in a company. `Seat` is one person in one
 * company, loaded again for every request, so losing a role or a seat takes effect at once.
 */
export class Seat {
  constructor(company, member) {
    this.company = company;
    this.member = member;
    this.cid = company._id;
    this.uid = member.userId;
    this.isAdmin = ['owner', 'admin'].includes(member.role);
    this.isGuest = member.role === 'guest';
  }

  static async find(companyId, userId) {
    const [company, member] = await Promise.all([Company.findById(companyId).lean(), Member.findById(`${companyId}:${userId}`).lean()]);
    if (!company || !member?.active) throw missing();
    if (company.state === 'suspended') throw denied('This company is suspended. Contact ZupLine support');
    if (company.state !== 'approved') throw denied('This company is not approved yet');
    return new Seat(company, member);
  }

  needAdmin() {
    if (!this.isAdmin) throw denied('Only company admins can do this');
  }

  needStaff() {
    if (this.isGuest) throw denied('Guests cannot do this');
  }

  /** The room and this person's place in it. Rooms they are not in look like they do not exist. */
  async room(roomId) {
    const [room, me] = await Promise.all([Room.findById(roomId).lean(), RoomMember.findById(`${roomId}:${this.uid}`).lean()]);
    if (!room || !me || room.companyId !== this.cid) throw missing();
    return { room, me, leads: await this.leads(room, me) };
  }

  async leads(room, me) {
    if (this.isAdmin || me?.lead) return true;
    return Boolean(room.teamId && (await TeamMember.exists({ _id: `${room.teamId}:${this.uid}`, lead: true })));
  }

  async team(teamId) {
    const [team, me] = await Promise.all([Team.findById(teamId).lean(), TeamMember.findById(`${teamId}:${this.uid}`).lean()]);
    if (!team || team.companyId !== this.cid || (!me && (this.isGuest || (team.isPrivate && !this.isAdmin)))) throw missing();
    return { team, me, leads: this.isAdmin || Boolean(me?.lead) };
  }

  /** Of these people, the ones who work here. Guests only see people they share a room with. */
  async colleagues(userIds) {
    const found = await Member.find({ _id: { $in: userIds.map((id) => `${this.cid}:${id}`) }, active: true }).lean();
    if (!this.isGuest) return found;
    const seen = new Set(await this.seenByGuest());
    return found.filter((m) => seen.has(m.userId));
  }

  async seenByGuest() {
    const mine = await RoomMember.find({ userId: this.uid, companyId: this.cid }).select('roomId').limit(200).lean();
    return RoomMember.distinct('userId', { roomId: { $in: mine.map((m) => m.roomId) } });
  }

  log(what, detail = '') {
    return Audit.create({ _id: newId(), companyId: this.cid, by: this.uid, name: this.member.name, what, detail: String(detail).slice(0, 300) }).catch(() => {});
  }
}

const statusOf = (m) => (m.status?.text || m.status?.emoji) && (!m.status.until || m.status.until > new Date()) ? { emoji: m.status.emoji || '', text: m.status.text || '', until: m.status.until || null } : null;

export async function person(m) {
  return {
    id: m.userId, name: m.name, title: m.title, department: m.department, role: m.role, active: m.active,
    avatar: await pictureLink(m.avatarKey),
    presence: isAtWork(m.userId) || ['busy', 'dnd'].includes(m.presence) ? m.presence : 'offline',
    status: statusOf(m),
  };
}

/** Names and photos for the ids used in an answer, people who left included. */
export async function peopleMap(companyId, userIds) {
  const list = [...new Set(userIds.filter(Boolean))];
  if (!list.length) return [];
  const rows = await Member.find({ _id: { $in: list.map((id) => `${companyId}:${id}`) } }).lean();
  return Promise.all(rows.map(person));
}

// ---------------------------------------------------------------- joining and leaving rooms

/** Adds people and moves the member count only by those who were really added. */
export async function addToRoom(room, userIds, { lead = false } = {}) {
  const list = [...new Set(userIds)];
  if (!list.length) return [];
  const have = new Set((await RoomMember.find({ _id: { $in: list.map((u) => `${room._id}:${u}`) } }).select('userId').lean()).map((m) => m.userId));
  const fresh = list.filter((u) => !have.has(u));
  if (!fresh.length) return [];
  const seq = (await Room.findById(room._id).select('seq').lean())?.seq || 0;
  const rows = fresh.map((userId) => ({ _id: `${room._id}:${userId}`, companyId: room.companyId, roomId: room._id, userId, lead, read: seq }));
  let added = rows.length;
  try {
    await RoomMember.insertMany(rows, { ordered: false });
  } catch (err) {
    if (!isDuplicate(err)) throw err;
    added = err.insertedDocs?.length ?? err.result?.insertedCount ?? 0;
  }
  await Room.updateOne({ _id: room._id }, { $inc: { members: added } });
  emitToUsers(fresh, { t: 'work.rooms', companyId: room.companyId });
  void import('../platform/workApps.js').then((m) => m.onWorkJoin(room, fresh)).catch((err) => console.error('[platform] join event', err.message));
  return fresh;
}

export async function dropFromRoom(room, userIds) {
  const gone = await RoomMember.deleteMany({ _id: { $in: userIds.map((u) => `${room._id}:${u}`) } });
  if (gone.deletedCount) await Room.updateOne({ _id: room._id }, { $inc: { members: -gone.deletedCount } });
  emitToUsers(userIds, { t: 'work.rooms', companyId: room.companyId });
  return gone.deletedCount;
}

export async function addToTeam(team, userIds, { lead = false } = {}) {
  const added = [];
  for (const userId of [...new Set(userIds)]) {
    try {
      await TeamMember.create({ _id: `${team._id}:${userId}`, companyId: team.companyId, teamId: team._id, userId, lead });
      added.push(userId);
    } catch (err) {
      if (!isDuplicate(err)) throw err;
    }
  }
  if (added.length) {
    await Team.updateOne({ _id: team._id }, { $inc: { members: added.length } });
    for (const room of await Room.find({ teamId: team._id, isPrivate: false, archived: false }).lean()) await addToRoom(room, added);
  }
  return added;
}

export async function dropFromTeam(team, userId) {
  const gone = await TeamMember.deleteOne({ _id: `${team._id}:${userId}` });
  if (gone.deletedCount) await Team.updateOne({ _id: team._id }, { $inc: { members: -1 } });
  for (const room of await Room.find({ teamId: team._id }).lean()) await dropFromRoom(room, [userId]);
}

// ---------------------------------------------------------------- joining and leaving a company

export async function openCompany(company, reviewNote = '') {
  await Company.updateOne({ _id: company._id }, { $set: { state: 'approved', reviewNote, reviewedAt: new Date() } });
  if (await Room.exists({ companyId: company._id, isMain: true })) return;
  const make = (name, topic, leadsOnly) =>
    Room.create({ _id: newId(), companyId: company._id, kind: 'channel', name, topic, leadsOnly, isMain: true, by: company.ownerId });
  const rooms = [await make('announcements', 'News from the company', true), await make('general', 'Everyone in the company', false)];
  for (const room of rooms) await addToRoom(room, [company.ownerId], { lead: true });
}

export const keyOfName = (name) => name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
export const digitsOf = (user) => (user.phone.startsWith('+') ? user.phone : `${user.countryCode}${user.phone}`).replace(/\D/g, '');

export async function acceptInvite(invite, user) {
  const company = await Company.findById(invite.companyId).lean();
  if (company?.state !== 'approved') throw missing();
  // Taking the seat and checking the limit is one step, so two people cannot take the last one.
  const seat = await Company.updateOne({ _id: company._id, $expr: { $lt: ['$members', '$maxMembers'] } }, { $inc: { members: 1 } });
  if (!seat.modifiedCount) throw bad(409, 'This company has no free places. Ask its admin');
  const name = invite.name || user.displayName || 'Member';
  const set = { companyId: company._id, userId: String(user._id), name, nameKey: keyOfName(name), phone: digitsOf(user), role: invite.role, title: invite.title, department: invite.department, active: true };
  const old = await Member.findOneAndUpdate({ _id: `${company._id}:${user._id}` }, { $set: set }, { upsert: true }).lean();
  if (old?.active) await Company.updateOne({ _id: company._id }, { $inc: { members: -1 } });
  await Invite.deleteOne({ _id: invite._id });
  if (invite.role !== 'guest') {
    for (const room of await Room.find({ companyId: company._id, kind: 'channel', isMain: true }).lean()) await addToRoom(room, [String(user._id)]);
  }
  return company;
}

export async function removeMember(companyId, userId) {
  const was = await Member.findOneAndUpdate({ _id: `${companyId}:${userId}`, active: true, role: { $ne: 'owner' } }, { $set: { active: false, role: 'member' } }).lean();
  if (!was) throw missing();
  await Company.updateOne({ _id: companyId }, { $inc: { members: -1 } });
  const [rooms, teams] = await Promise.all([
    RoomMember.find({ userId, companyId }).select('roomId').lean(),
    TeamMember.find({ userId, companyId }).select('teamId').lean(),
  ]);
  await RoomMember.deleteMany({ userId, companyId });
  await TeamMember.deleteMany({ userId, companyId });
  await Room.updateMany({ _id: { $in: rooms.map((r) => r.roomId) } }, { $inc: { members: -1 } });
  await Team.updateMany({ _id: { $in: teams.map((t) => t.teamId) } }, { $inc: { members: -1 } });
  await Task.updateMany({ companyId, assignee: userId, state: { $ne: 'done' } }, { $set: { assignee: (await Company.findById(companyId).select('ownerId').lean()).ownerId } });
  emitToUsers([userId], { t: 'work.company', companyId });
  if (userId.startsWith('app_')) await (await import('../platform/workApps.js')).forgetApp(companyId, userId);
  return was;
}

export const directId = (cid, a, b) => `${cid}.d.${[a, b].sort().join('.')}`;
