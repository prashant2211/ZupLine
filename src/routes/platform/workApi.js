import { Router } from 'express';
import { DevApp } from '../../models/Platform.js';
import { Member, Message, Room, RoomMember } from '../../models/Work.js';
import { appWithSecret, countUse, limiter, readToken, tokenOf } from '../../services/platform/core.js';
import { answer, botSeat, directWith, idOfTs, install, isBot, post, tsOf, uninstall } from '../../services/platform/workApps.js';
import { emojiOf, isTeams, nameOfEmoji, readBody } from '../../services/platform/workFormat.js';
import { addToRoom, dropFromRoom } from '../../services/work/access.js';
import { announceChange, deleteMessage } from '../../services/work/messages.js';
import { takeCode } from './social.js';

/** The Work API, in the shape of the Slack Web API, and incoming webhooks for Slack and Teams bodies. */
const router = Router();
const calls = limiter(20, 60);
const hooks = limiter(1, 20);
class Fail extends Error {
  constructor(code, more) {
    super(code);
    this.more = more;
  }
}
const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const base = (req) => `${req.protocol}://${req.get('host')}`;
const parsed = (v) => {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    throw new Fail('invalid_blocks');
  }
};

router.get(['/oauth/v2/authorize', '/work/oauth/v2/authorize'], (req, res) => {
  const q = new URLSearchParams(Object.entries(req.query).filter(([, v]) => typeof v === 'string'));
  q.set('product', 'work');
  res.redirect(`/developers/authorize/?${q}`);
});

const READ = { im: 'im:history', group: 'groups:history', channel: 'channels:history' };
const typeOf = (r) => (r.kind === 'direct' ? 'im' : r.kind === 'channel' && !r.isPrivate ? 'channel' : 'group');
const roomView = (r, inIt) => ({ id: r._id, name: r.name || '', is_channel: typeOf(r) === 'channel', is_group: typeOf(r) === 'group', is_im: r.kind === 'direct', is_private: typeOf(r) !== 'channel', is_archived: Boolean(r.archived), is_general: Boolean(r.isMain && r.name === 'general'), is_member: inIt, topic: { value: r.topic || '' }, num_members: r.members, created: Math.floor(new Date(r.createdAt) / 1000) });
const messageView = (m) => ({ type: 'message', user: m.by, ...(isBot(m.by) ? { bot_id: m.by } : {}), text: m.text, ts: tsOf(m._id), ...(m.parentId ? { thread_ts: tsOf(m.parentId) } : m.replies ? { thread_ts: tsOf(m._id), reply_count: m.replies } : {}), ...(m.reactions?.some((r) => r.by.length) ? { reactions: m.reactions.filter((r) => r.by.length).map((r) => ({ name: nameOfEmoji(r.e), users: r.by, count: r.by.length })) } : {}), ...(m.editedAt ? { edited: { ts: String(Math.floor(new Date(m.editedAt) / 1000)) } } : {}) });
const userView = (m) => ({ id: m.userId, team_id: m.companyId, name: m.name, real_name: m.name, deleted: !m.active, is_bot: isBot(m.userId), is_admin: ['owner', 'admin'].includes(m.role), is_owner: m.role === 'owner', is_restricted: m.role === 'guest', profile: { real_name: m.name, display_name: m.name, title: m.title || '' } });

const has = (t, ...any) => {
  if (!any.some((s) => t.scopes.includes(s))) throw new Fail('missing_scope', { needed: any[0], provided: t.scopes.join(',') });
};
/** A room the app may know about: one it is in, or an open channel. Others do not exist for it. */
async function roomFor(seat, id, mustBeIn = true) {
  const r = await Room.findById(str(id)).lean();
  const inIt = r && Boolean(await RoomMember.exists({ _id: `${r._id}:${seat.uid}` }));
  if (!r || r.companyId !== seat.cid || (!inIt && typeOf(r) !== 'channel')) throw new Fail('channel_not_found');
  if (mustBeIn && !inIt) throw new Fail('not_in_channel');
  return { r, inIt };
}
async function messageFor(seat, channel, ts) {
  const { r } = await roomFor(seat, channel);
  const m = await Message.findOne({ _id: idOfTs(ts), roomId: r._id, deleted: false }).lean();
  if (!m) throw new Fail('message_not_found');
  return m;
}
const pageOf = (p, max) => Math.min(Math.max(Number(p.limit) || 100, 1), max);

const methods = {
  'auth.test': async (seat, _p, t, req) => ({ url: base(req), team: seat.company.name, user: seat.member.name, team_id: seat.cid, user_id: seat.uid, bot_id: seat.uid, app_id: t.app._id }),
  async 'auth.revoke'(_seat, _p, t) {
    await uninstall(t.app._id, t.companyId);
    return { revoked: true };
  },
  'team.info': async (seat) => ({ team: { id: seat.cid, name: seat.company.name } }),
  async 'chat.postMessage'(seat, p, t) {
    has(t, 'chat:write');
    let room;
    if (await Member.exists({ _id: `${seat.cid}:${str(p.channel)}` })) {
      has(t, 'im:write');
      room = await directWith(seat, str(p.channel));
    } else {
      const name = /^#(.+)$/.exec(str(p.channel))?.[1];
      const byName = name && (await Room.findOne({ companyId: seat.cid, kind: 'channel', isPrivate: false, archived: false, name }).sort({ isMain: -1 }).lean());
      const found = await roomFor(seat, byName ? byName._id : p.channel, false);
      room = found.r;
      if (!found.inIt) {
        if (!t.scopes.includes('chat:write.public')) throw new Fail('not_in_channel');
        await addToRoom(room, [seat.uid]);
      }
    }
    if (room.archived) throw new Fail('is_archived');
    const m = await post(seat, room, { ...p, blocks: parsed(p.blocks), attachments: parsed(p.attachments) }, p.thread_ts ? idOfTs(p.thread_ts) : undefined);
    return { channel: room._id, ts: tsOf(m.id), message: { type: 'message', user: seat.uid, bot_id: seat.uid, text: m.text, ts: tsOf(m.id) } };
  },
  async 'chat.postEphemeral'(seat, p, t) {
    has(t, 'chat:write');
    const { r } = await roomFor(seat, p.channel);
    if (!(await RoomMember.exists({ _id: `${r._id}:${str(p.user)}` }))) throw new Fail('user_not_in_channel');
    const m = await answer(t.app, seat.cid, r._id, str(p.user), { ...p, blocks: parsed(p.blocks), attachments: parsed(p.attachments), response_type: 'ephemeral' });
    return { message_ts: tsOf(m.id) };
  },
  async 'chat.update'(seat, p, t) {
    has(t, 'chat:write');
    const m = await messageFor(seat, p.channel, p.ts);
    if (m.by !== seat.uid) throw new Fail('cant_update_message');
    const out = readBody({ text: p.text, blocks: parsed(p.blocks), attachments: parsed(p.attachments) }, new Map());
    if (!out.text.trim()) throw new Fail('no_text');
    await Message.updateOne({ _id: m._id }, { $set: { text: out.text.trim().slice(0, 8000), buttons: out.buttons, editedAt: new Date() } });
    await announceChange(m._id);
    return { channel: m.roomId, ts: tsOf(m._id), text: out.text };
  },
  async 'chat.delete'(seat, p, t) {
    has(t, 'chat:write');
    const m = await messageFor(seat, p.channel, p.ts);
    if (m.by !== seat.uid) throw new Fail('cant_delete_message');
    await deleteMessage(m);
    return { channel: m.roomId, ts: tsOf(m._id) };
  },
  async 'conversations.list'(seat, p, t) {
    has(t, 'channels:read');
    const mine = await RoomMember.find({ userId: seat.uid, companyId: seat.cid }).select('roomId').lean();
    const isIn = new Set(mine.map((m) => m.roomId));
    const types = new Set((str(p.types) || 'public_channel').split(',').map((s) => s.trim()));
    const or = [];
    if (types.has('public_channel')) or.push({ kind: 'channel', isPrivate: false });
    if (types.has('private_channel') || types.has('mpim')) or.push({ _id: { $in: [...isIn] }, $or: [{ kind: 'group' }, { isPrivate: true, kind: 'channel' }] });
    if (types.has('im')) or.push({ _id: { $in: [...isIn] }, kind: 'direct' });
    if (!or.length) throw new Fail('invalid_types');
    const limit = pageOf(p, 1000);
    const rows = await Room.find({ $and: [{ companyId: seat.cid, ...(str(p.cursor) ? { _id: { $gt: str(p.cursor) } } : {}), ...(str(p.exclude_archived) === 'true' || p.exclude_archived === true ? { archived: false } : {}) }, { $or: or }] }).sort({ _id: 1 }).limit(limit + 1).lean();
    return { channels: rows.slice(0, limit).map((r) => roomView(r, isIn.has(r._id))), response_metadata: { next_cursor: rows.length > limit ? rows[limit - 1]._id : '' } };
  },
  async 'conversations.info'(seat, p, t) {
    has(t, 'channels:read');
    const { r, inIt } = await roomFor(seat, p.channel, false);
    return { channel: roomView(r, inIt) };
  },
  async 'conversations.join'(seat, p, t) {
    has(t, 'channels:join');
    const { r } = await roomFor(seat, p.channel, false);
    if (typeOf(r) !== 'channel') throw new Fail('method_not_supported_for_channel_type');
    if (r.archived) throw new Fail('is_archived');
    await addToRoom(r, [seat.uid]);
    return { channel: roomView(r, true) };
  },
  async 'conversations.leave'(seat, p) {
    const { r } = await roomFor(seat, p.channel);
    if (r.kind === 'direct') throw new Fail('method_not_supported_for_channel_type');
    await dropFromRoom(r, [seat.uid]);
    return {};
  },
  async 'conversations.members'(seat, p, t) {
    has(t, 'channels:read');
    const { r } = await roomFor(seat, p.channel);
    const limit = pageOf(p, 1000);
    const rows = await RoomMember.find({ roomId: r._id, ...(str(p.cursor) ? { userId: { $gt: str(p.cursor) } } : {}) }).sort({ userId: 1 }).limit(limit + 1).select('userId').lean();
    return { members: rows.slice(0, limit).map((m) => m.userId), response_metadata: { next_cursor: rows.length > limit ? rows[limit - 1].userId : '' } };
  },
  async 'conversations.history'(seat, p, t) {
    const { r } = await roomFor(seat, p.channel);
    has(t, READ[typeOf(r)]);
    const limit = pageOf(p, 200);
    const range = { ...(str(p.cursor) || str(p.latest) ? { $lt: idOfTs(p.cursor || p.latest) } : {}), ...(str(p.oldest) ? { $gt: idOfTs(p.oldest) } : {}) };
    const rows = await Message.find({ roomId: r._id, parentId: null, deleted: false, ...(Object.keys(range).length ? { _id: range } : {}) }).sort({ _id: -1 }).limit(limit + 1).lean();
    return { messages: rows.slice(0, limit).map(messageView), has_more: rows.length > limit, response_metadata: { next_cursor: rows.length > limit ? tsOf(rows[limit - 1]._id) : '' } };
  },
  async 'conversations.replies'(seat, p, t) {
    const { r } = await roomFor(seat, p.channel);
    has(t, READ[typeOf(r)]);
    const top = await messageFor(seat, p.channel, p.ts);
    const rows = await Message.find({ roomId: r._id, parentId: top._id, deleted: false }).sort({ _id: 1 }).limit(200).lean();
    return { messages: [top, ...rows].map(messageView), has_more: false };
  },
  async 'conversations.open'(seat, p, t) {
    has(t, 'im:write');
    const users = str(p.users).split(',').map((s) => s.trim()).filter(Boolean);
    if (users.length !== 1) throw new Fail('users_list_not_supplied');
    return { channel: { id: (await directWith(seat, users[0]))._id } };
  },
  async 'users.list'(seat, p, t) {
    has(t, 'users:read');
    const limit = pageOf(p, 200);
    const rows = await Member.find({ companyId: seat.cid, active: true, ...(str(p.cursor) ? { _id: { $gt: `${seat.cid}:${str(p.cursor)}` } } : {}) }).sort({ _id: 1 }).limit(limit + 1).lean();
    return { members: rows.slice(0, limit).map(userView), response_metadata: { next_cursor: rows.length > limit ? rows[limit - 1].userId : '' } };
  },
  async 'users.info'(seat, p, t) {
    has(t, 'users:read');
    const m = await Member.findById(`${seat.cid}:${str(p.user)}`).lean();
    if (!m) throw new Fail('user_not_found');
    return { user: userView(m) };
  },
  'reactions.add': (seat, p, t) => react(seat, p, t, true),
  'reactions.remove': (seat, p, t) => react(seat, p, t, false),
  async 'reactions.get'(seat, p, t) {
    has(t, 'reactions:read');
    return { type: 'message', channel: str(p.channel), message: messageView(await messageFor(seat, p.channel, p.timestamp)) };
  },
};
async function react(seat, p, t, on) {
  has(t, 'reactions:write');
  const e = emojiOf(p.name);
  if (!e) throw new Fail('invalid_name');
  const m = await messageFor(seat, p.channel, p.timestamp);
  const mine = m.reactions?.find((r) => r.e === e)?.by.includes(seat.uid);
  if (on === Boolean(mine)) throw new Fail(on ? 'already_reacted' : 'no_reaction');
  if (!on) await Message.updateOne({ _id: m._id }, { $pull: { 'reactions.$[r].by': seat.uid } }, { arrayFilters: [{ 'r.e': e }] });
  else {
    const hit = await Message.updateOne({ _id: m._id, 'reactions.e': e }, { $addToSet: { 'reactions.$.by': seat.uid } });
    if (!hit.matchedCount) await Message.updateOne({ _id: m._id, 'reactions.e': { $ne: e }, 'reactions.29': { $exists: false } }, { $push: { reactions: { e, by: [seat.uid] } } });
  }
  await announceChange(m._id);
  return {};
}

const codeOf = (err) => (err instanceof Fail || /^[a-z_]+$/.test(err.message) ? err.message : err.status === 404 ? 'not_found' : err.status === 403 ? 'restricted_action' : err.status ? 'invalid_arguments' : 'internal_error');

router.all(['/work/api/oauth.v2.access'], async (req, res) => {
  try {
    const p = { ...req.query, ...req.body };
    const basic = /^Basic\s+(\S+)$/i.exec(req.get('authorization') || '')?.[1];
    const [id, secret] = basic ? Buffer.from(basic, 'base64').toString().split(':') : [str(p.client_id), str(p.client_secret)];
    const app = await appWithSecret(id, secret);
    if (!app) return res.json({ ok: false, error: 'bad_client_secret' });
    const row = await takeCode(app, p);
    if (!row?.companyId) return res.json({ ok: false, error: 'invalid_code' });
    const { token, hook, botId } = await install(app, { companyId: row.companyId, userId: row.userId, scopes: row.scopes, roomId: row.roomId });
    const seat = await botSeat(row.companyId, app._id);
    res.json({ ok: true, access_token: token, token_type: 'bot', scope: row.scopes.join(','), bot_user_id: botId, app_id: app._id, team: { id: seat.cid, name: seat.company.name }, authed_user: { id: row.userId }, ...(hook ? { incoming_webhook: { channel: `#${hook.room.name}`, channel_id: hook.room._id, url: `${base(req)}/backend/hooks/${app._id}/${hook.token}` } } : {}) });
  } catch (err) {
    if (codeOf(err) === 'internal_error') console.error('[work api]', err.message);
    res.json({ ok: false, error: codeOf(err) });
  }
});

router.all('/work/api/:method', async (req, res) => {
  let t = null;
  try {
    const token = tokenOf(req);
    if (!token) throw new Fail('not_authed');
    t = await readToken(token);
    if (!t || t.kind !== 'work') throw new Fail('invalid_auth');
    if (!calls(`${t.app._id}:${t.companyId}`)) {
      res.set('Retry-After', '3').status(429);
      throw new Fail('ratelimited');
    }
    countUse(t.app._id, 'calls');
    const run = Object.hasOwn(methods, req.params.method) && methods[req.params.method];
    if (!run) throw new Fail('unknown_method');
    const seat = await botSeat(t.companyId, t.app._id).catch(() => {
      throw new Fail('account_inactive');
    });
    res.json({ ok: true, ...(await run(seat, { ...req.query, ...req.body }, t, req)) });
  } catch (err) {
    const code = codeOf(err);
    if (code === 'internal_error') console.error('[work api]', err.message);
    if (t) countUse(t.app._id, 'fails');
    res.json({ ok: false, error: code, ...(err.more || {}) });
  }
});

/** The address itself is the key, as with Slack and Teams. */
async function hookOf(req, respond) {
  const t = await readToken(req.params.token);
  if (!t || t.kind !== 'hook' || (t.name === 'respond') !== respond || (!respond && t.app._id !== req.params.app)) return null;
  return t;
}
const bodyOf = (req) => (typeof req.body?.payload === 'string' ? parsed(req.body.payload) : req.body || {});

router.post('/hooks/:app/:token', async (req, res) => {
  try {
    const t = await hookOf(req, false);
    if (!t) return res.status(404).type('text').send('no_service');
    if (!hooks(t._id)) return res.status(429).set('Retry-After', '1').type('text').send('rate_limited');
    const seat = await botSeat(t.companyId, t.app._id);
    const { r } = await roomFor(seat, t.roomId);
    const body = bodyOf(req);
    countUse(t.app._id, 'calls');
    await post(seat, r, body);
    res.type('text').send(isTeams(body) ? '1' : 'ok');
  } catch (err) {
    const code = codeOf(err);
    if (code === 'internal_error') console.error('[work hook]', err.message);
    res.status(code === 'internal_error' ? 500 : 400).type('text').send(code);
  }
});

router.post('/work/respond/:token', async (req, res) => {
  try {
    const t = await hookOf(req, true);
    if (!t) return res.status(404).json({ ok: false, error: 'expired_url' });
    if (!hooks(t._id)) return res.status(429).json({ ok: false, error: 'ratelimited' });
    await answer(await DevApp.findById(t.appId).lean(), t.companyId, t.roomId, t.userId, bodyOf(req));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: codeOf(err) });
  }
});
export default router;
