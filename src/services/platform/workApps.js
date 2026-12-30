import { DevApp, Install, Token } from '../../models/Platform.js';
import { Company, Member, Room, RoomMember } from '../../models/Work.js';
import { newId } from '../social/posts.js';
import { addToRoom, directId, keyOfName, peopleMap, removeMember, Seat } from '../work/access.js';
import { bad } from '../work/errors.js';
import { sendMessage } from '../work/messages.js';
import { countUse, makeToken, unseal } from './core.js';
import { send, workHeaders } from './hooks.js';
import { request } from './net.js';
import { idsIn, nameOfEmoji, readBody } from './workFormat.js';

/**
 * Apps inside companies. An app is a guest of the company with its own id, so it can only see
 * the rooms it was added to, and people see and remove it like anyone else.
 */
export const botIdOf = (appId) => `app_${appId}`;
export const isBot = (id) => String(id).startsWith('app_');
/** Message ids, written like the time stamps of Slack. */
export const tsOf = (id) => `${id.slice(0, 10)}.${id.slice(10)}`;
export const idOfTs = (v) => String(v ?? '').replace('.', '');

export async function botSeat(companyId, appId) {
  const seat = await Seat.find(companyId, botIdOf(appId));
  seat.isApp = true;
  return seat;
}

export async function install(app, { companyId, userId, scopes, roomId }) {
  const botId = botIdOf(app._id);
  const _id = `${companyId}:${botId}`;
  const name = (app.bot?.name || app.name).slice(0, 60);
  const fields = { companyId, userId: botId, name, nameKey: keyOfName(name), title: 'App', role: 'guest', active: true };
  if (!(await Member.exists({ _id, active: true }))) {
    const free = await Company.updateOne({ _id: companyId, $expr: { $lt: ['$members', '$maxMembers'] } }, { $inc: { members: 1 } });
    if (!free.modifiedCount) throw bad(409, 'This company has no free places');
  }
  await Member.updateOne({ _id }, { $set: fields }, { upsert: true });
  await Install.updateOne({ _id: `${app._id}:${companyId}` }, { $set: { appId: app._id, companyId, botId, scopes, by: userId } }, { upsert: true });
  await (await Seat.find(companyId, userId)).log('Added an app', app.name);
  await Token.deleteMany({ appId: app._id, companyId, kind: 'work' });
  const token = await makeToken({ kind: 'work', appId: app._id, companyId, userId, scopes }, { prefix: 'zlb-' });
  let hook = null;
  if (roomId) {
    const room = await Room.findById(roomId).lean();
    await addToRoom(room, [botId]);
    hook = { room, token: await makeToken({ kind: 'hook', appId: app._id, companyId, userId, roomId, name: room.name }, { prefix: 'h', keep: true }) };
  }
  return { token, hook, botId };
}

/** Called when a member is removed, so an app that is taken out loses its keys at once. */
export async function forgetApp(companyId, botId) {
  const appId = botId.slice(4);
  await Token.deleteMany({ appId, companyId });
  await Install.deleteOne({ _id: `${appId}:${companyId}` });
}
export const uninstall = (appId, companyId) => removeMember(companyId, botIdOf(appId));

/** Sends a message written for Slack or Teams, as the app. */
export async function post(seat, room, body, parentId) {
  const wanted = idsIn(body);
  const names = new Map(wanted.length ? (await Member.find({ _id: { $in: wanted.map((id) => `${seat.cid}:${id}`) }, active: true }).select('userId name').lean()).map((m) => [m.userId, m.name]) : []);
  const m = readBody(body, names);
  if (!m.text.trim() && !m.buttons.length) throw bad(400, 'no_text');
  const out = await sendMessage(seat, room._id, { text: m.text.trim().slice(0, 8000) || m.buttons.map((b) => b.title).join(' / '), mentions: m.mentions, everyone: m.everyone, buttons: m.buttons, parentId });
  countUse(botless(seat.uid), 'messages');
  return out.messages[0];
}
const botless = (id) => id.slice(4);

/** The private chat of the app with one person. */
export async function directWith(seat, userId) {
  const other = await Member.findOne({ _id: `${seat.cid}:${userId}`, active: true }).lean();
  if (!other || isBot(userId)) throw bad(404, 'user_not_found');
  const _id = directId(seat.cid, seat.uid, other.userId);
  await Room.updateOne({ _id }, { $setOnInsert: { companyId: seat.cid, kind: 'direct', by: seat.uid } }, { upsert: true });
  const room = await Room.findById(_id).lean();
  await addToRoom(room, [seat.uid, userId]);
  return room;
}

// ---------------------------------------------------------------- events

const KIND = (room) => (room.kind === 'direct' ? ['message.im', 'im:history', 'im'] : room.kind === 'channel' && !room.isPrivate ? ['message.channels', 'channels:history', 'channel'] : ['message.groups', 'groups:history', 'group']);

/** Installs of apps that are in this room and want this event. */
async function wanting(companyId, roomId, want) {
  const installs = await Install.find({ companyId }).lean();
  if (!installs.length) return [];
  const here = new Set((await RoomMember.find({ _id: { $in: installs.map((i) => `${roomId}:${i.botId}`) } }).select('userId').lean()).map((r) => r.userId));
  const near = installs.filter((i) => here.has(i.botId));
  if (!near.length) return [];
  const apps = new Map((await DevApp.find({ _id: { $in: near.map((i) => i.appId) }, blocked: false }).lean()).map((a) => [a._id, a]));
  return near.map((i) => ({ i, app: apps.get(i.appId) })).filter(({ i, app }) => app?.hooks?.work?.url && want(i, app.hooks.work.fields));
}
const tell = (app, i, name, event) =>
  send(app, {
    product: 'work', event: name, url: app.hooks.work.url,
    body: { team_id: i.companyId, api_app_id: app._id, event, type: 'event_callback', event_id: `Ev${newId()}`, event_time: Math.floor(Date.now() / 1000), authorizations: [{ team_id: i.companyId, user_id: i.botId, is_bot: true }] },
  });

export async function onWorkMessage(companyId, room, row) {
  if (row.kind === 'system') return;
  const [name, scope, type] = KIND(room);
  const mentioned = new Set(row.mentions || []);
  const list = await wanting(companyId, room._id, (i, f) => i.botId !== row.by && ((f.includes(name) && i.scopes.includes(scope)) || (f.includes('app_mention') && mentioned.has(i.botId) && i.scopes.includes('app_mentions:read'))));
  if (!list.length) return;
  let text = row.text || '';
  for (const p of await peopleMap(companyId, [...mentioned])) text = text.replaceAll(`@${p.name}`, `<@${p.id}>`);
  const event = { user: row.by, ...(isBot(row.by) ? { bot_id: row.by } : {}), text, ts: tsOf(row._id), event_ts: tsOf(row._id), channel: room._id, team: companyId, ...(row.parentId ? { thread_ts: tsOf(row.parentId) } : {}), ...(row.files?.length ? { files: row.files.map((id) => ({ id })) } : {}) };
  for (const { i, app } of list) {
    const f = app.hooks.work.fields;
    if (f.includes(name) && i.scopes.includes(scope)) await tell(app, i, name, { type: 'message', channel_type: type, ...event });
    if (f.includes('app_mention') && mentioned.has(i.botId) && i.scopes.includes('app_mentions:read')) await tell(app, i, 'app_mention', { type: 'app_mention', ...event });
  }
}
export async function onWorkReaction(m, by, emoji, on) {
  const type = on ? 'reaction_added' : 'reaction_removed';
  for (const { i, app } of await wanting(m.companyId, m.roomId, (x, f) => x.botId !== by && f.includes(type) && x.scopes.includes('reactions:read'))) {
    await tell(app, i, type, { type, user: by, reaction: nameOfEmoji(emoji), item: { type: 'message', channel: m.roomId, ts: tsOf(m._id) }, item_user: m.by, event_ts: tsOf(newId()) });
  }
}
export async function onWorkJoin(room, userIds) {
  if (room.kind !== 'channel') return;
  const scope = room.isPrivate ? 'groups:history' : 'channels:read';
  for (const { i, app } of await wanting(room.companyId, room._id, (x, f) => f.includes('member_joined_channel') && x.scopes.includes(scope))) {
    for (const user of userIds.slice(0, 50)) await tell(app, i, 'member_joined_channel', { type: 'member_joined_channel', user, channel: room._id, channel_type: room.isPrivate ? 'G' : 'C', team: room.companyId });
  }
}

// ---------------------------------------------------------------- commands and buttons

const respondUrl = async (base, app, seat, roomId) => `${base}/backend/work/respond/${await makeToken({ kind: 'hook', appId: app._id, companyId: seat.cid, userId: seat.uid, roomId, name: 'respond', expiresAt: new Date(Date.now() + 1_800_000) }, { prefix: 'r' })}`;

/** Where an answer goes: the room, if everyone may see it and the app is or may come in. Else the private chat. */
export async function answer(app, companyId, roomId, userId, body) {
  const bot = await botSeat(companyId, app._id);
  const room = await Room.findById(roomId).lean();
  if (body.response_type === 'in_channel' && room) {
    if (room.kind === 'channel' && !room.isPrivate) await addToRoom(room, [bot.uid]);
    if (await RoomMember.exists({ _id: `${roomId}:${bot.uid}` })) return post(bot, room, body);
  }
  return post(bot, await directWith(bot, userId), body);
}

export async function commandsIn(companyId) {
  const installs = (await Install.find({ companyId }).lean()).filter((i) => i.scopes.includes('commands'));
  const apps = installs.length ? await DevApp.find({ _id: { $in: installs.map((i) => i.appId) }, blocked: false }).lean() : [];
  return apps.flatMap((app) => app.commands.map((c) => ({ ...c, app })));
}

/** `/ticket printer is broken`, written in a room. The line itself is an ordinary message. */
export async function runCommand(seat, roomId, text, base) {
  const [, name, rest] = /^\/([a-z0-9_-]{1,32})(?:\s+([\s\S]*))?$/i.exec(text) || [];
  if (!name) return;
  const hit = (await commandsIn(seat.cid)).find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (!hit) return;
  const { app } = hit;
  const { room } = await seat.room(roomId);
  const body = new URLSearchParams({
    team_id: seat.cid, team_domain: seat.company.name, channel_id: roomId, channel_name: room.kind === 'direct' ? 'directmessage' : room.name || 'privategroup', user_id: seat.uid, user_name: seat.member.name,
    command: `/${hit.name}`, text: rest || '', api_app_id: app._id, trigger_id: newId(), response_url: await respondUrl(base, app, seat, roomId),
  }).toString();
  countUse(app._id, 'events');
  try {
    const res = await request(hit.url, { method: 'POST', body, timeout: 3000, headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...workHeaders(unseal(app.secret).toString('utf8'), body) } });
    if (res.status !== 200) throw new Error(`it answered with ${res.status}`);
    const out = res.body.toString('utf8').trim();
    if (!out) return;
    let answerBody = { text: out };
    if (out.startsWith('{')) answerBody = JSON.parse(out);
    if (answerBody.text || answerBody.blocks || answerBody.attachments) await answer(app, seat.cid, roomId, seat.uid, answerBody);
  } catch (err) {
    await answer(app, seat.cid, roomId, seat.uid, { text: `/${hit.name} did not work: ${/^it answered with/.test(err.message) ? err.message : 'the app did not give a correct answer in time'}` });
  }
}

export async function pressButton(seat, m, buttonId, base) {
  const b = (m.buttons || []).find((x) => x.id === buttonId);
  const app = b && !b.url && isBot(m.by) ? await DevApp.findOne({ _id: m.by.slice(4), blocked: false }).lean() : null;
  if (!app?.bot?.actionsUrl || !(await Install.exists({ _id: `${app._id}:${seat.cid}` }))) throw bad(409, 'This button does not work any more');
  const room = await Room.findById(m.roomId).select('name').lean();
  const payload = {
    type: 'block_actions', api_app_id: app._id, team: { id: seat.cid, domain: seat.company.name }, user: { id: seat.uid, name: seat.member.name, username: seat.member.name }, channel: { id: m.roomId, name: room?.name || '' },
    container: { type: 'message', message_ts: tsOf(m._id), channel_id: m.roomId }, message: { ts: tsOf(m._id), text: m.text, user: m.by }, trigger_id: newId(), response_url: await respondUrl(base, app, seat, m.roomId),
    actions: [{ type: 'button', action_id: b.id, block_id: b.block || '', text: { type: 'plain_text', text: b.title }, ...(b.value ? { value: b.value } : {}), action_ts: tsOf(newId()) }],
  };
  await send(app, { product: 'work', event: 'block_actions', url: app.bot.actionsUrl, type: 'application/x-www-form-urlencoded', body: new URLSearchParams({ payload: JSON.stringify(payload) }).toString() });
}
