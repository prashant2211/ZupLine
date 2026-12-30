import { Router } from 'express';
import multer from 'multer';
import { Chat } from '../../models/Chat.js';
import { Message } from '../../models/Message.js';
import { ApiMedia, ApiMessage, BizNumber, BotUpdate, Business, Contact, Delivery } from '../../models/Platform.js';
import { User } from '../../models/User.js';
import { serializeMessage } from '../messages.js';
import { emitToUsers } from '../../services/realtime.js';
import { botChat, botSelf, ChatError, openMedia, writeTo } from '../../services/platform/business.js';
import { countUse, hashOf, limiter, seal, unseal } from '../../services/platform/core.js';
import { checkUrl, fetchFile } from '../../services/platform/net.js';
import { checkFile, MAX_FILE, react } from '../../services/platform/outgoing.js';

/** The Bot API, in the shape of the one Telegram has: /bot<token>/<method>. */
const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE, files: 1, fields: 40 } });
const calls = limiter(30, 60);
const no = (text, code = 400) => new ChatError(code, code === 400 ? `Bad Request: ${text}` : text, '', code);
const need = (ok, text) => {
  if (!ok) throw no(text);
};
const json = (v, name) => {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    throw no(`can't parse ${name}`);
  }
};

async function botOf(token) {
  const n = /^\d{15}:[\w-]{20,80}$/.test(token) ? await BizNumber.findOne({ 'bot.hash': hashOf(token) }).lean() : null;
  if (!n) return null;
  const biz = await Business.findById(n.businessId).lean();
  return biz && !biz.blocked ? { n, app: biz.apps[0] ? { _id: biz.apps[0] } : null } : null;
}
async function personOf(n, chatId) {
  const c = await Contact.findOne({ numberId: n._id, ref: Number(chatId) || 0 }).lean();
  const user = c && (await User.findById(c.userId).lean());
  need(user, 'chat not found');
  return { c, user };
}
async function messageOf(n, c, seq) {
  const m = await ApiMessage.findOne({ numberId: n._id, userId: c.userId, seq: Number(seq) || 0 }).lean();
  need(m, 'message not found');
  return m;
}

/** Buttons of a message. Our phones show inline buttons and keyboards the same way. */
function markup(value) {
  const m = json(value, 'reply keyboard markup JSON object');
  const rows = m?.inline_keyboard || m?.keyboard;
  if (!rows) return {};
  need(Array.isArray(rows) && rows.every(Array.isArray), 'the keyboard is a list of rows');
  const buttons = [];
  const payloads = [];
  for (const b of rows.flat()) {
    const title = String((typeof b === 'string' ? b : b?.text) || '').trim();
    need(title && title.length <= 64, 'text buttons are 1 to 64 characters');
    if (m.keyboard) {
      buttons.push({ type: 'reply', title });
      payloads.push({ kind: 'keyboard', id: title, title });
    } else if (b.url) {
      need(/^https?:\/\/\S+$/i.test(b.url), 'inline keyboard button URL is invalid');
      buttons.push({ type: 'url', title, url: String(b.url).slice(0, 2000) });
    } else {
      need(typeof b.callback_data === 'string' && b.callback_data && Buffer.byteLength(b.callback_data) <= 64, 'BUTTON_DATA_INVALID');
      buttons.push({ type: 'reply', title });
      payloads.push({ kind: 'callback', id: b.callback_data, title });
    }
  }
  need(buttons.length <= 30, 'too many buttons');
  return { extra: { v: 1, buttons }, payloads };
}
/** parse_mode: the app shows plain text, so tags are taken out and their text stays. */
function plain(value, mode) {
  const s = String(value ?? '');
  if (/^html$/i.test(mode || '')) return s.replace(/<a\s+href="([^"]*)"[^>]*>(.*?)<\/a>/gis, '$2 ($1)').replace(/<\/?(b|strong|i|em|u|ins|s|strike|del|code|pre|span|blockquote|tg-spoiler)(\s[^>]*)?>/gi, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  if (/^markdown/i.test(mode || '')) return s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)').replace(/(?<!\\)[*_~`]/g, '').replace(/\\([_*[\]()~`>#+\-=|{}.!])/g, '$1');
  return s;
}

async function sendOut({ n, app }, p, what) {
  const { c, user } = await personOf(n, p.chat_id);
  const to = json(p.reply_parameters, 'reply parameters')?.message_id || p.reply_to_message_id;
  const buttons = markup(p.reply_markup);
  const extra = buttons.extra ? { ...buttons.extra, body: what.text || '' } : null;
  const sent = await writeTo(n, user, { ...what, ...buttons, extra, replyTo: to ? (await messageOf(n, c, to))._id : '', bot: true, app });
  return { message_id: sent.seq, from: botSelf(n), chat: botChat(c, user), date: Math.floor(new Date(sent.at) / 1000), ...(what.type ? (what.text ? { caption: what.text } : {}) : { text: what.text }) };
}

const sendFile = (field, type) => async (bot, p, file) => {
  let f;
  if (file) f = { data: file.buffer, mime: file.mimetype, name: file.originalname };
  else {
    const v = String(p[field] || '');
    need(v, `there is no ${field} in the request`);
    const old = /^\d{15}$/.test(v) ? await ApiMedia.findOne({ _id: v, numberId: bot.n._id }).lean() : null;
    if (old) f = { data: await openMedia(bot.n, old), mime: old.mime, name: old.name };
    else {
      need(/^https?:\/\//i.test(v), 'wrong file identifier/HTTP URL specified');
      try {
        f = await fetchFile(v, 20 * 1024 * 1024);
      } catch (err) {
        throw no(`failed to get HTTP URL content: ${err.message}`);
      }
      f.mime = String(f.mime || '').split(';')[0].trim();
      f.name = decodeURIComponent(new URL(v).pathname.split('/').pop() || '');
    }
  }
  checkFile(type === 'voice' ? 'audio' : type, f.mime, f.data.length);
  const text = plain(p.caption, p.parse_mode);
  need(text.length <= 1024, 'message caption is too long');
  const secs = Number(p.duration) || 0;
  return sendOut(bot, p, { type, text, file: { ...f, name: f.name || type }, ...(secs ? { meta: { durationMs: secs * 1000 } } : {}) });
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const polling = new Map(); // number -> newest getUpdates call; an older one gives way

const methods = {
  getme: async ({ n }) => ({ ...botSelf(n), can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false }),
  async getupdates({ n }, p, _file, req) {
    if (n.bot.url) throw no("Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first", 409);
    const offset = Number(p.offset) || 0;
    const allowed = json(p.allowed_updates, 'allowed updates');
    if (Array.isArray(allowed)) await BizNumber.updateOne({ _id: n._id }, { $set: { 'bot.allowed': allowed.map(String).slice(0, 20) } });
    if (offset > 0) await BotUpdate.deleteMany({ numberId: n._id, seq: { $lt: offset } });
    const mine = Symbol('poll');
    polling.set(n._id, mine);
    const until = Date.now() + Math.min(Math.max(Number(p.timeout) || 0, 0), 50) * 1000;
    try {
      for (;;) {
        const rows = await BotUpdate.find({ numberId: n._id }).sort({ seq: 1 }).limit(Math.min(Math.max(Number(p.limit) || 100, 1), 100)).lean();
        if (rows.length || Date.now() >= until || req.destroyed) return rows.map((r) => JSON.parse(unseal(r.body).toString('utf8')));
        await wait(700);
        if (polling.get(n._id) !== mine) throw no('Conflict: terminated by other getUpdates request; make sure that only one bot instance is running', 409);
      }
    } finally {
      if (polling.get(n._id) === mine) polling.delete(n._id);
    }
  },
  async setwebhook({ n }, p) {
    if (!p.url) return methods.deletewebhook({ n }, p);
    const ok = checkUrl(p.url);
    need(!ok.error, `bad webhook: ${ok.error}`);
    need(!p.secret_token || /^[\w-]{1,256}$/.test(p.secret_token), 'secret token contains unallowed characters');
    const allowed = json(p.allowed_updates, 'allowed updates');
    await BizNumber.updateOne({ _id: n._id }, { $set: { 'bot.url': ok.url, 'bot.secret': p.secret_token ? seal(p.secret_token) : '', ...(Array.isArray(allowed) ? { 'bot.allowed': allowed.map(String).slice(0, 20) } : {}) } });
    if (String(p.drop_pending_updates) === 'true') await BotUpdate.deleteMany({ numberId: n._id });
    return true;
  },
  async deletewebhook({ n }, p) {
    await BizNumber.updateOne({ _id: n._id }, { $set: { 'bot.url': '', 'bot.secret': '' } });
    if (String(p.drop_pending_updates) === 'true') await BotUpdate.deleteMany({ numberId: n._id });
    return true;
  },
  async getwebhookinfo({ n }) {
    const url = n.bot.url || '';
    const [pending, last] = url ? await Promise.all([Delivery.countDocuments({ product: 'bot', url, state: 'waiting' }), Delivery.findOne({ product: 'bot', url, error: { $nin: ['', null] } }).sort({ _id: -1 }).lean()]) : [await BotUpdate.countDocuments({ numberId: n._id }), null];
    return { url, has_custom_certificate: false, pending_update_count: pending, ...(last ? { last_error_date: Math.floor(new Date(last.updatedAt) / 1000), last_error_message: last.error } : {}), ...(n.bot.allowed?.length ? { allowed_updates: n.bot.allowed } : {}) };
  },
  async sendmessage(bot, p) {
    const text = plain(p.text, p.parse_mode);
    need(text.trim(), 'message text is empty');
    need(text.length <= 4096, 'message is too long');
    return sendOut(bot, p, { text });
  },
  sendphoto: sendFile('photo', 'image'),
  senddocument: sendFile('document', 'document'),
  sendvideo: sendFile('video', 'video'),
  sendaudio: sendFile('audio', 'audio'),
  sendvoice: sendFile('voice', 'voice'),
  async sendlocation(bot, p) {
    const [lat, lng] = [Number(p.latitude), Number(p.longitude)];
    need(p.latitude !== undefined && Math.abs(lat) <= 90 && Math.abs(lng) <= 180, 'wrong latitude or longitude');
    return sendOut(bot, p, { type: 'location', meta: { lat, lng, label: '' } });
  },
  async sendcontact(bot, p) {
    need(p.phone_number && p.first_name, 'phone number and first name are needed');
    return sendOut(bot, p, { type: 'contact', meta: { name: [p.first_name, p.last_name].filter(Boolean).join(' ').slice(0, 120), phone: String(p.phone_number).slice(0, 30) } });
  },
  async sendchataction({ n }, p) {
    const { c } = await personOf(n, p.chat_id);
    emitToUsers([c.userId], { t: 'typing', chatId: c.chatId, userId: n.userId, from: n.userId, kind: /record/.test(p.action) ? 'recording' : 'typing' });
    return true;
  },
  async setmessagereaction({ n }, p) {
    const { c } = await personOf(n, p.chat_id);
    await react(n, (await messageOf(n, c, p.message_id))._id, json(p.reaction, 'reaction')?.[0]?.emoji || '');
    return true;
  },
  async deletemessage({ n }, p) {
    const { c } = await personOf(n, p.chat_id);
    const m = await messageOf(n, c, p.message_id);
    need(m.out && Date.now() - new Date(m.createdAt) < 48 * 3_600_000, "message can't be deleted");
    await Message.updateOne({ _id: m._id }, { $set: { deletedForEveryone: true, ciphertext: '', reactions: [] }, $unset: { extra: 1, mediaKey: 1, mediaMeta: 1 } });
    const [chat, doc] = await Promise.all([Chat.findById(m.chatId).lean(), Message.findById(m._id).lean()]);
    emitToUsers(chat.participants.map((x) => x.userId), { t: 'message.updated', payload: serializeMessage(doc, c.userId) });
    return true;
  },
  async getfile({ n }, p) {
    const m = await ApiMedia.findOne({ _id: String(p.file_id), numberId: n._id }).lean();
    need(m, 'invalid file_id');
    return { file_id: m._id, file_unique_id: m._id, file_size: m.size, file_path: `media/${m._id}` };
  },
  async getchat({ n }, p) {
    const { c, user } = await personOf(n, p.chat_id);
    return botChat(c, user);
  },
  async answercallbackquery() {
    return true;
  },
  async setmycommands({ n }, p) {
    const list = json(p.commands, 'commands');
    need(Array.isArray(list) && list.length <= 100 && list.every((x) => /^[a-z0-9_]{1,32}$/.test(x?.command) && typeof x.description === 'string' && x.description && x.description.length <= 256), 'BOT_COMMAND_INVALID');
    await BizNumber.updateOne({ _id: n._id }, { $set: { 'bot.commands': list.map((x) => ({ command: x.command, description: x.description })) } });
    return true;
  },
  getmycommands: async ({ n }) => n.bot.commands || [],
  async deletemycommands({ n }) {
    await BizNumber.updateOne({ _id: n._id }, { $set: { 'bot.commands': [] } });
    return true;
  },
};

const fail = (res, err) => {
  const known = err instanceof ChatError;
  if (!known) console.error('[bot]', err.message);
  const code = known ? err.status : 500;
  res.status(code).json({ ok: false, error_code: code, description: known ? [err.message, err.details].filter(Boolean).join('. ') : 'Internal Server Error', ...(code === 429 ? { parameters: { retry_after: 3 } } : {}) });
};

router.all(/^\/bot(\d+:[\w-]+)\/(\w+)$/, async (req, res, next) => {
  try {
    const bot = await botOf(req.params[0]);
    if (!bot) throw new ChatError(401, 'Unauthorized', '', 401);
    if (!calls(bot.n._id)) throw new ChatError(429, 'Too Many Requests: retry after 3', '', 429);
    req.bot = bot;
    next();
  } catch (err) {
    fail(res, err);
  }
}, (req, res, next) => upload.any()(req, res, (err) => (err ? fail(res, no(err.message)) : next())), async (req, res) => {
  try {
    const run = Object.hasOwn(methods, req.params[1].toLowerCase()) && methods[req.params[1].toLowerCase()];
    if (!run) throw new ChatError(404, 'Not Found: method not found', '', 404);
    if (req.bot.app) countUse(req.bot.app._id, 'calls');
    res.json({ ok: true, result: await run(req.bot, { ...req.query, ...req.body }, req.files?.[0], req) });
  } catch (err) {
    if (req.bot.app) countUse(req.bot.app._id, 'fails');
    fail(res, err);
  }
});

router.get(/^\/file\/bot(\d+:[\w-]+)\/media\/(\d{15})$/, async (req, res) => {
  try {
    const bot = await botOf(req.params[0]);
    const m = bot && (await ApiMedia.findOne({ _id: req.params[1], numberId: bot.n._id }).lean());
    if (!m) throw new ChatError(404, 'Not Found', '', 404);
    const data = await openMedia(bot.n, m);
    res.set({ 'Content-Type': m.mime || 'application/octet-stream', 'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' });
    res.end(data);
  } catch (err) {
    fail(res, err);
  }
});

export default router;
