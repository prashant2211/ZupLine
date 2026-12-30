import crypto from 'crypto';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { env } from '../../config/env.js';
import { Chat } from '../../models/Chat.js';
import { Media } from '../../models/Media.js';
import { Message } from '../../models/Message.js';
import { ApiMedia, ApiMessage, BizNumber, BotUpdate, Business, Contact, DevApp } from '../../models/Platform.js';
import { User } from '../../models/User.js';
import { serializeMessage } from '../../routes/messages.js';
import { usesChanged } from '../admin/people.js';
import { keyedPartition } from '../hashing/consistentHash.js';
import { getSnowflake } from '../ids/snowflake.js';
import { newMediaObject, s3 } from '../media/s3.js';
import { notifyMessagePush } from '../push/fcm.js';
import { emitToUsers, watchPeople } from '../realtime.js';
import { applyChatReceipts } from '../receipts.js';
import { isDuplicate } from '../social/posts.js';
import { chatKeys, decryptFile, decryptText, encryptBytes, encryptText, newKeys } from './chatKeys.js';
import { countUse, createNumbered, isPlatformReady, limiter, newNumber, seal, unseal } from './core.js';
import { send as sendHook } from './hooks.js';

/**
 * Business numbers. In the app a number is a person like any other, so every phone can already
 * chat with it, encrypted as always. The other end of that chat is this server: it holds the key
 * of the number, reads what people write to it and passes it on to the apps of the business.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const WINDOW_MS = DAY;
export const OFFICIAL = 'ZupLine';
const PHONE_CC = '+888';

export class ChatError extends Error {
  constructor(code, message, details = '', status = 400) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

const perNumber = limiter(80, 80);
const perPair = limiter(1 / 3, 20);

// ---------------------------------------------------------------- numbers

/** user id -> number id, for all numbers. Looked at for every message, so it is kept in memory. */
const numberOf = new Map();
export const isBusinessUser = (userId) => numberOf.has(String(userId));

const about = (name) => `Business account. ${name} and the services it uses can read what you write here. Send STOP to stop its messages.`;

export async function createNumber({ businessId, name, test = false, official = false }) {
  const keys = newKeys();
  const userId = getSnowflake(env).nextId();
  for (;;) {
    const phone = `888${crypto.randomInt(0, 1e9).toString().padStart(9, '0')}`; // no real mobile number looks like this
    try {
      await User.create({
        _id: userId, phone, countryCode: PHONE_CC, displayName: name, about: about(name), identityPublicKey: keys.publicKey, identityPublicKeys: [keys.publicKey],
        uses: 8, lastSeenPrivacy: 'nobody', onlinePrivacy: 'same', business: { verified: official }, tenantPartition: keyedPartition(`${PHONE_CC}:${phone}`, 64),
      });
      const row = await createNumbered(BizNumber, { businessId, userId, phone, name, ...keys, test, official, state: test || official ? 'connected' : 'pending' });
      numberOf.set(userId, row._id);
      return row;
    } catch (err) {
      if (!isDuplicate(err) || !err.keyPattern?.phone) throw err;
    }
  }
}

export async function renameNumber(number, name, verified) {
  await BizNumber.updateOne({ _id: number._id }, { $set: { name } });
  await User.updateOne({ _id: number.userId }, { $set: { displayName: name, about: number.profile?.about || about(name), ...(verified === undefined ? {} : { 'business.verified': verified }) } });
}

export const waOf = (u) => `${u.countryCode}${u.phone}`.replace(/\D/g, '');
export const phoneOf = (n) => `${PHONE_CC} ${n.phone}`;

/** Someone by their full number, with the country code. */
export async function findPerson(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 17) return null;
  const or = [1, 2, 3, 4].map((n) => ({ phone: digits.slice(n), countryCode: { $in: [`+${digits.slice(0, n)}`, digits.slice(0, n)] } }));
  return User.findOne({ $or: [...or, { phone: digits, countryCode: { $in: ['', '+'] } }], business: null }).lean();
}

// ---------------------------------------------------------------- sending

export async function contactFor(number, user) {
  const _id = `${number._id}:${user._id}`;
  const old = await Contact.findById(_id).lean();
  if (old) return old;
  let chat = await Chat.findOne({ type: 'direct', 'participants.userId': { $all: [number.userId, String(user._id)] } }).lean();
  if (!chat) {
    const id = getSnowflake(env).nextId();
    chat = await Chat.create({
      _id: id, type: 'direct', participants: [{ userId: String(user._id) }, { userId: number.userId }], createdBy: number.userId,
      partitionKey: keyedPartition([number.userId, String(user._id)].sort().join(':'), 64), shard: 'shard-a', lastMessageAt: new Date(), lamport: 1,
    });
    usesChanged([user._id]);
  }
  for (;;) {
    try {
      return (await Contact.create({ _id, numberId: number._id, userId: String(user._id), chatId: String(chat._id), wa: waOf(user), ref: crypto.randomInt(100_000_000, 4_000_000_000) })).toObject();
    } catch (err) {
      if (!isDuplicate(err)) throw err;
      const now = await Contact.findById(_id).lean();
      if (now) return now;
    }
  }
}

const inWindow = (c) => Boolean(c.lastInAt && Date.now() - c.lastInAt < WINDOW_MS && (!c.stoppedAt || c.lastInAt > c.stoppedAt));

/** Whether this message may be sent now, by the rules people know from other business messengers. */
async function mayWrite(number, contact, { template, bot }) {
  if (number.official) return;
  if (number.state !== 'connected') throw new ChatError(131031, 'This number cannot send messages', number.state === 'pending' ? 'Its display name is waiting for review' : 'It was turned off', 403);
  if (!perNumber(number._id)) throw new ChatError(130429, 'Rate limit hit', 'Up to 80 messages in a second for each number', 429);
  if (!perPair(contact._id)) throw new ChatError(131056, 'Too many messages to the same person', 'Wait a little before you write to this person again', 429);
  if (number.test && !number.recipients.some((r) => r.userId === contact.userId)) throw new ChatError(131030, 'Recipient phone number not in allowed list', 'A test number only writes to people you added as recipients in the developer console');
  if (contact.stoppedAt && !inWindow(contact) && template?.category !== 'AUTHENTICATION') throw new ChatError(131050, 'This person stopped messages from this business', 'They get messages again when they write START', 403);
  if (contact.stoppedAt && template?.category === 'MARKETING') throw new ChatError(131050, 'This person stopped messages from this business', '', 403);
  if (bot) {
    if (!contact.lastInAt) throw new ChatError(403, "bot can't initiate conversation with a user", '', 403);
    return;
  }
  if (inWindow(contact)) return;
  if (!template) throw new ChatError(131047, 'Re-engagement message', 'More than 24 hours have passed since this person last wrote to you. Send an approved template instead');
  if (contact.wroteFirstAt && Date.now() - contact.wroteFirstAt < DAY) return;
  const today = await Contact.countDocuments({ numberId: number._id, wroteFirstAt: { $gt: new Date(Date.now() - DAY) } });
  if (today >= number.tier) throw new ChatError(131048, 'Messaging limit reached', `This number may write first to ${number.tier} people in 24 hours`, 429);
  await Contact.updateOne({ _id: contact._id }, { $set: { wroteFirstAt: new Date() } });
}

/** What older versions of the app show instead of buttons. */
function withFallback(text, extra) {
  if (!extra?.buttons?.length) return text;
  const lines = extra.buttons.filter((b) => b.type !== 'reply').map((b) => (b.type === 'url' ? `${b.title}: ${b.url}` : b.type === 'call' ? `${b.title}: ${b.phone}` : `${b.title}: ${b.code}`));
  const replies = extra.buttons.filter((b) => b.type === 'reply').map((b) => b.title);
  if (replies.length) lines.push(`Reply: ${replies.join(' / ')}`);
  return [text, lines.join('\n')].filter(Boolean).join('\n\n');
}

const upload = (Key, Body, mime) => s3.send(new PutObjectCommand({ Bucket: env.aws.bucket, Key, Body, ContentType: 'application/octet-stream', Metadata: { 'x-direct': '1', 'x-server-wrap': '0', 'x-e2e': '1', 'x-mime': String(mime || '').slice(0, 80) }, ServerSideEncryption: 'AES256' }));
export async function readObject(Key) {
  const res = await s3.send(new GetObjectCommand({ Bucket: env.aws.bucket, Key }));
  return Buffer.from(await res.Body.transformToByteArray());
}

/**
 * Writes to a person from a number. `type` is a type of the app: text, image, video, audio,
 * document, location or contact. `extra` holds the parts of a template and its buttons for the app;
 * `payloads` stays here and says what a tapped button means.
 */
export async function writeTo(number, user, { type = 'text', text = '', meta = null, file = null, extra = null, payloads = null, replyTo = '', template = null, bot = false, app = null }) {
  if (!user || user.business) throw new ChatError(131026, 'Message undeliverable', 'This number does not use ZupLine');
  const [key] = chatKeys(number, user);
  if (!key) throw new ChatError(131026, 'Message undeliverable', 'This person has not finished setting up ZupLine');
  const contact = await contactFor(number, user);
  await mayWrite(number, contact, { template, bot });
  const id = getSnowflake(env).nextId();
  let mediaKey;
  if (file) {
    const o = newMediaObject(type, number.userId);
    mediaKey = o.key;
    await upload(o.key, encryptBytes(file.data, key), file.mime);
    await Media.create({ _id: o.id, key: o.key, folder: o.folder, contentType: file.mime, userId: number.userId, size: file.data.length, chatId: contact.chatId, messageId: id });
  }
  const shown = withFallback(text, extra);
  const plain = type === 'text' ? shown : JSON.stringify({ t: type, ...(file ? { mime: file.mime, name: file.name, size: file.data.length } : {}), ...(shown ? { caption: shown } : {}), ...(meta || {}) });
  const ciphertext = encryptText(plain, key);
  const chat = await Chat.findByIdAndUpdate(
    contact.chatId,
    { $inc: { lamport: 1 }, $set: { lastMessageAt: new Date(), lastMessagePreviewCipher: ciphertext.length <= 4096 ? ciphertext : '', lastMessageId: id, lastMessageType: type, lastMessageSenderId: number.userId, 'participants.$[].hidden': false } },
    { new: true },
  ).lean();
  if (!chat) throw new ChatError(131026, 'Message undeliverable');
  const seq = (await BizNumber.findByIdAndUpdate(number._id, { $inc: { seq: 1 } }, { new: true }).select('seq').lean()).seq;
  await ApiMessage.create({ _id: id, numberId: number._id, userId: String(user._id), chatId: String(chat._id), out: true, seq, type, template: template?._id, category: template?.category || (bot ? 'BOT' : 'SERVICE'), buttons: payloads || undefined, appId: app?._id, day: new Date().toISOString().slice(0, 10) });
  const doc = await Message.create({
    _id: id, chatId: chat._id, senderId: number.userId, ciphertext, contentType: type, mediaKey, mediaMeta: file ? { mime: file.mime, size: file.data.length, ...(meta?.durationMs ? { durationMs: meta.durationMs } : {}) } : undefined,
    idempotencyKey: `api-${id}`, clientMsgId: `api-${id}`, replyToId: replyTo || undefined, lamport: chat.lamport, partition: keyedPartition(chat._id, 64), extra: extra ? encryptText(JSON.stringify(extra), key) : undefined,
  });
  const payload = serializeMessage(doc.toObject(), number.userId);
  emitToUsers(chat.participants.map((p) => p.userId), { t: 'message.created', payload });
  const line = (type === 'text' ? text : text || '').replace(/[\u0000-\u001F]+/g, ' ').trim().slice(0, 180);
  notifyMessagePush({ ...payload, participantIds: chat.participants.map((p) => p.userId), chatType: 'direct', notifyPreview: number.official ? 'New message' : line }).catch((err) => console.error('[push]', err.message));
  if (app) countUse(app._id, 'messages');
  if (!number.official) void quietly(tellStatus(number, id, contact, 'sent', app));
  return { id, seq, contact, at: doc.createdAt };
}

const quietly = (p) => p.catch((err) => console.error('[platform]', err.message));

// ---------------------------------------------------------------- telling the apps

export const messageId = (id) => `zlmid.${Buffer.from(String(id)).toString('base64url')}`;
export const plainId = (v) => (/^zlmid\.[\w-]+$/.test(String(v)) ? Buffer.from(String(v).slice(6), 'base64url').toString() : '');

async function appsOf(number) {
  const biz = await Business.findById(number.businessId).lean();
  if (!biz || biz.blocked) return [];
  return (await DevApp.find({ _id: { $in: biz.apps }, blocked: false }).lean()).filter((a) => a.products.includes('chat'));
}

async function tellGraph(number, field, value, only) {
  for (const app of await appsOf(number)) {
    if (only && !only(app)) continue;
    const hook = app.hooks?.chat;
    if (!hook?.url || !hook.fields.includes(field)) continue;
    const product = app.compat ? 'whatsapp' : 'zupline';
    const meta = value.messages || value.statuses ? { messaging_product: product, metadata: { display_phone_number: waOf({ countryCode: PHONE_CC, phone: number.phone }), phone_number_id: number._id } } : {};
    await sendHook(app, { product: 'chat', event: field === 'messages' ? (value.statuses ? `status: ${value.statuses[0].status}` : `message: ${value.messages[0].type}`) : field, url: hook.url, body: { object: `${product}_business_account`, entry: [{ id: number.businessId, changes: [{ value: { ...meta, ...value }, field }] }] } });
  }
}
export const tellTemplates = async (businessId, value) => {
  const n = await BizNumber.findOne({ businessId }).lean();
  if (n) await tellGraph(n, 'message_template_status_update', value);
};

async function tellStatus(number, id, contact, status) {
  await tellGraph(number, 'messages', { statuses: [{ id: messageId(id), status, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: contact.wa }] });
}

async function tellBot(number, update) {
  if (!number.bot?.hash) return;
  const kind = Object.keys(update)[0];
  if (number.bot.allowed?.length && !number.bot.allowed.includes(kind)) return;
  const seq = (await BizNumber.findByIdAndUpdate(number._id, { $inc: { seq: 1 } }, { new: true }).select('seq').lean()).seq;
  const body = { update_id: seq, ...update };
  if (!number.bot.url) return void (await BotUpdate.create({ _id: `${number._id}:${seq}`, numberId: number._id, seq, body: seal(JSON.stringify(body)) }));
  const biz = await Business.findById(number.businessId).select('apps').lean();
  await sendHook({ _id: biz?.apps[0] || number._id }, { product: 'bot', event: kind, url: number.bot.url, body, secretHeader: number.bot.secret ? unseal(number.bot.secret).toString('utf8') : '' });
}

// ---------------------------------------------------------------- receiving

const FILE_TYPES = ['image', 'video', 'audio', 'voice', 'document', 'sticker'];

export const botUser = (c, user) => ({ id: c.ref, is_bot: false, first_name: user.displayName || 'ZupLine user' });
export const botChat = (c, user) => ({ id: c.ref, type: 'private', first_name: user.displayName || 'ZupLine user' });

async function receive(number, chat, doc) {
  const user = await User.findById(doc.senderId).lean();
  if (!user || number.state === 'off') return;
  const keys = chatKeys(number, user);
  const contact = await contactFor(number, user);
  const plain = decryptText(doc.ciphertext, keys);
  // The other phone sees two ticks: the message reached the business.
  if (await applyChatReceipts(Message, chat, number.userId, { read: false })) emitToUsers([doc.senderId], { t: 'chat.receipts', chatId: chat._id, status: 'delivered', by: number.userId, at: new Date() });
  if (!plain) return console.error('[platform] a message to', number._id, 'could not be opened');
  let meta = {};
  if (doc.contentType !== 'text') {
    try {
      meta = JSON.parse(plain.text) || {};
    } catch {
      return;
    }
  }
  const text = doc.contentType === 'text' ? plain.text : String(meta.caption || '');
  const now = new Date();
  const word = doc.contentType === 'text' ? text.trim().toUpperCase() : '';
  const stop = word === 'STOP';
  const set = { lastInAt: now, ...(stop ? { stoppedAt: new Date(+now + 1) } : {}) };
  await Contact.updateOne({ _id: contact._id }, { $set: set, ...(word === 'START' || word === '/START' ? { $unset: { stoppedAt: 1 } } : {}) });
  if (number.official) return;
  if (stop) void quietly(writeTo({ ...number, official: true }, user, { text: `You will not get more messages from ${number.name}. Send START to get them again.` }));

  const answered = doc.replyToId ? await ApiMessage.findOne({ _id: doc.replyToId, numberId: number._id }).lean() : null;
  const tapped = doc.contentType === 'text' ? (answered || (await ApiMessage.findOne({ chatId: String(chat._id), out: true }).sort({ _id: -1 }).lean()))?.buttons?.find((b) => b.title.toLowerCase() === text.trim().toLowerCase()) : null;
  const asked = tapped ? answered || (await ApiMessage.findOne({ chatId: String(chat._id), out: true }).sort({ _id: -1 }).lean()) : answered;
  const seq = (await BizNumber.findByIdAndUpdate(number._id, { $inc: { seq: 1 } }, { new: true }).select('seq').lean()).seq;
  await ApiMessage.create({ _id: String(doc._id), numberId: number._id, userId: String(user._id), chatId: String(chat._id), out: false, seq, type: doc.contentType, day: now.toISOString().slice(0, 10) });

  let media = null;
  if (FILE_TYPES.includes(doc.contentType) && doc.mediaKey) {
    media = await createNumbered(ApiMedia, { numberId: number._id, key: doc.mediaKey, mime: meta.mime || doc.mediaMeta?.mime || '', name: meta.name || '', size: meta.size || doc.mediaMeta?.size || 0, messageId: String(doc._id), chatUserId: String(user._id) });
  }
  void quietly(tellGraph(number, 'messages', { contacts: [{ profile: { name: user.displayName || '' }, wa_id: contact.wa }], messages: [graphMessage(doc, { contact, text, meta, media, tapped, asked })] }));
  void quietly(tellBot(number, await botMessage({ doc, contact, user, text, meta, media, tapped, asked, seq, number })));
}

function graphMessage(doc, { contact, text, meta, media, tapped, asked }) {
  const base = { from: contact.wa, id: messageId(doc._id), timestamp: String(Math.floor(new Date(doc.createdAt) / 1000)), ...(asked ? { context: { from: undefined, id: messageId(asked._id) } } : {}) };
  if (tapped?.kind === 'template') return { ...base, type: 'button', button: { payload: tapped.id, text: tapped.title } };
  if (tapped?.kind === 'button') return { ...base, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: tapped.id, title: tapped.title } } };
  if (tapped?.kind === 'list') return { ...base, type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: tapped.id, title: tapped.title, ...(tapped.about ? { description: tapped.about } : {}) } } };
  switch (doc.contentType) {
    case 'text':
      return { ...base, type: 'text', text: { body: text } };
    case 'location':
      return { ...base, type: 'location', location: { latitude: meta.lat, longitude: meta.lng, ...(meta.label ? { name: meta.label } : {}) } };
    case 'contact':
      return { ...base, type: 'contacts', contacts: [{ name: { formatted_name: meta.name || '' }, phones: [{ phone: meta.phone || '' }] }] };
    default: {
      if (!media) return { ...base, type: 'unsupported', errors: [{ code: 131051, title: 'Message type is not supported' }] };
      const type = doc.contentType === 'voice' ? 'audio' : doc.contentType;
      return { ...base, type, [type]: { id: media._id, mime_type: media.mime, ...(text ? { caption: text } : {}), ...(type === 'document' ? { filename: media.name } : {}), ...(doc.contentType === 'voice' ? { voice: true } : {}) } };
    }
  }
}

async function botMessage({ doc, contact, user, text, meta, media, tapped, asked, seq, number }) {
  const date = Math.floor(new Date(doc.createdAt) / 1000);
  const chat = botChat(contact, user);
  if (tapped?.kind === 'callback') {
    return { callback_query: { id: String(doc._id), from: botUser(contact, user), chat_instance: contact._id, data: tapped.id, message: { message_id: asked?.seq, date, chat, from: botSelf(number) } } };
  }
  const m = { message_id: seq, from: botUser(contact, user), chat, date, ...(asked ? { reply_to_message: { message_id: asked.seq, date, chat } } : {}) };
  const file = media && { file_id: media._id, file_unique_id: media._id, file_size: media.size, mime_type: media.mime };
  switch (doc.contentType) {
    case 'text': {
      const cmd = /^\/[A-Za-z0-9_]{1,32}/.exec(text)?.[0];
      Object.assign(m, { text, ...(cmd ? { entities: [{ type: 'bot_command', offset: 0, length: cmd.length }] } : {}) });
      break;
    }
    case 'location':
      m.location = { latitude: meta.lat, longitude: meta.lng };
      break;
    case 'contact':
      m.contact = { phone_number: meta.phone || '', first_name: meta.name || '' };
      break;
    case 'image':
      if (file) m.photo = [{ ...file, width: doc.mediaMeta?.width || 0, height: doc.mediaMeta?.height || 0 }];
      if (text) m.caption = text;
      break;
    default:
      if (file) m[doc.contentType] = { ...file, ...(['video', 'audio', 'voice'].includes(doc.contentType) ? { duration: Math.round((meta.durationMs || 0) / 1000) } : { file_name: media.name }) };
      if (text) m.caption = text;
  }
  return { message: m };
}
export const botSelf = (n) => ({ id: Number(n._id), is_bot: true, first_name: n.name, username: `zl${n.phone}_bot` });

/** The bytes of a file: one an app uploaded, or one a person sent (still encrypted in storage). */
export async function openMedia(number, media) {
  const raw = await readObject(media.key);
  if (!media.chatUserId) return raw;
  const data = decryptFile(raw, chatKeys(number, await User.findById(media.chatUserId).lean()));
  if (!data) throw new ChatError(131052, 'Media download error', 'This file could not be opened');
  return data;
}

// ---------------------------------------------------------------- watching the chats

/** Marks what a person wrote as read, up to and including this message. */
export async function markRead(number, id) {
  const m = await ApiMessage.findOne({ _id: id, numberId: number._id, out: false }).lean();
  if (!m) return false;
  const chat = await Chat.findById(m.chatId).lean();
  if (await applyChatReceipts(Message, chat, number.userId, { read: true })) emitToUsers([m.userId], { t: 'chat.receipts', chatId: chat._id, status: 'read', by: number.userId, at: new Date() });
  return true;
}

async function onReceipt(number, event) {
  if (event.by === number.userId || !['delivered', 'read'].includes(event.status)) return;
  const from = event.status === 'read' ? ['sent', 'delivered'] : ['sent'];
  const rows = await ApiMessage.find({ chatId: String(event.chatId), out: true, status: { $in: from } }).sort({ _id: 1 }).limit(200).lean();
  if (!rows.length) return;
  const contact = await Contact.findOne({ _id: `${number._id}:${rows[0].userId}` }).lean();
  for (const r of rows) {
    const mine = await ApiMessage.updateOne({ _id: r._id, status: { $in: from } }, { $set: { status: event.status } });
    if (mine.modifiedCount && contact) await tellStatus(number, r._id, contact, event.status);
  }
}

async function onChange(number, p) {
  if (p.deletedForEveryone) return;
  const row = await ApiMessage.findOne({ _id: String(p.id), numberId: number._id }).lean();
  if (!row) return;
  const emoji = (p.reactions || []).find((r) => String(r.userId) === row.userId)?.emoji || '';
  if ((row.reaction || '') === emoji) return;
  await ApiMessage.updateOne({ _id: row._id }, { $set: { reaction: emoji } });
  const contact = await Contact.findById(`${number._id}:${row.userId}`).lean();
  const at = Math.floor(Date.now() / 1000);
  await tellGraph(number, 'messages', { contacts: [{ profile: {}, wa_id: contact.wa }], messages: [{ from: contact.wa, id: messageId(getSnowflake(env).nextId()), timestamp: String(at), type: 'reaction', reaction: { message_id: messageId(row._id), ...(emoji ? { emoji } : {}) } }] });
}

const queues = new Map(); // number -> last job, so what one number gets stays in order
function inOrder(id, job) {
  const next = (queues.get(id) || Promise.resolve()).then(job).catch((err) => console.error('[platform]', err.message));
  queues.set(id, next);
  void next.then(() => queues.get(id) === next && queues.delete(id));
}

function onEvent(userIds, event) {
  const hit = userIds.find((id) => numberOf.has(String(id)));
  if (!hit) return;
  const { t } = event;
  if (!['message.created', 'chat.receipts', 'message.updated'].includes(t)) return;
  const p = event.payload;
  if (t === 'message.created' && (String(p?.senderId) === String(hit) || p?.contentType === 'system')) return;
  const numberId = numberOf.get(String(hit));
  inOrder(numberId, async () => {
    const number = await BizNumber.findById(numberId).lean();
    if (!number) return;
    if (t === 'chat.receipts') return onReceipt(number, event);
    if (t === 'message.updated') return onChange(number, p);
    if (await ApiMessage.exists({ _id: String(p.id) })) return; // told twice
    const [chat, doc] = await Promise.all([Chat.findById(p.chatId).lean(), Message.findById(p.id).lean()]);
    if (chat?.type === 'direct' && doc) await receive(number, chat, doc);
  });
}

// ---------------------------------------------------------------- the ZupLine account

let official = null;
export async function writeAsZupLine(user, text) {
  if (!official) throw new ChatError(503, 'The platform is not ready');
  return writeTo(official, user, { text });
}

export async function startBusiness() {
  if (!isPlatformReady()) return console.warn('[platform] off: KEY_VAULT_SECRET is not set');
  for (const n of await BizNumber.find().select('userId').lean()) numberOf.set(n.userId, n._id);
  watchPeople(onEvent);
  official = await BizNumber.findOne({ official: true }).lean();
  if (!official) {
    await Business.updateOne({ _id: 'zupline' }, { $setOnInsert: { ownerId: 'zupline', name: OFFICIAL, check: { state: 'approved' } } }, { upsert: true });
    official = await createNumber({ businessId: 'zupline', name: OFFICIAL, official: true });
    await User.updateOne({ _id: official.userId }, { $set: { about: 'The official ZupLine account. Sign-in codes and news about your apps.' } });
  }
}
export { newNumber };

/** The answer of the super admin to the name of a number, or turning it off. */
export async function decideNumber(number, state, note, verified) {
  await BizNumber.updateOne({ _id: number._id }, { $set: { state, note } });
  await User.updateOne({ _id: number.userId }, { $set: { 'business.verified': state === 'connected' && verified } });
  await tellGraph({ ...number, state }, 'phone_number_name_update', { display_phone_number: phoneOf(number), decision: state === 'connected' ? 'APPROVED' : 'REJECTED', requested_verified_name: number.name, rejection_reason: note || null });
}
