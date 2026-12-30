import crypto from 'crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { env } from '../../config/env.js';
import { Chat } from '../../models/Chat.js';
import { Message } from '../../models/Message.js';
import { ApiMedia, ApiMessage, Template } from '../../models/Platform.js';
import { serializeMessage } from '../../routes/messages.js';
import { s3 } from '../media/s3.js';
import { emitToUsers } from '../realtime.js';
import { ChatError, findPerson, markRead, messageId, openMedia, plainId, waOf, writeTo } from './business.js';
import { createNumbered, hex } from './core.js';
import { fetchFile } from './net.js';
import { fillTemplate } from './templates.js';

/** Reads the body of a "send message" call, in the shape of the WhatsApp Cloud API, and sends it. */
const MB = 1024 * 1024;
export const MAX_FILE = 100 * MB;
const LIMITS = { image: 5 * MB, video: 16 * MB, audio: 16 * MB, document: MAX_FILE, sticker: MB };
const need = (ok, details) => {
  if (!ok) throw new ChatError(100, 'Invalid parameter', details);
};
const text = (v, max, name, optional) => {
  if (optional && (v === undefined || v === null || v === '')) return '';
  need(typeof v === 'string' && v.trim() && v.length <= max, `${name}: a text of 1 to ${max} characters`);
  return v;
};

export function checkFile(type, mime, size) {
  const kind = type === 'sticker' ? 'image' : type;
  need(kind === 'document' || String(mime).startsWith(`${kind}/`), `${type}: this file is ${mime || 'of an unknown type'}`);
  if (size > LIMITS[type]) throw new ChatError(131053, 'Media upload error', `${type}: up to ${LIMITS[type] / MB} MB`);
}

/** Keeps a file for a number. It stays in our private storage for 30 days. */
export async function keepFile(number, { data, mime, name = '' }) {
  const key = `platform/media/${number._id}/${hex(16)}`;
  await s3.send(new PutObjectCommand({ Bucket: env.aws.bucket, Key: key, Body: data, ContentType: 'application/octet-stream', ServerSideEncryption: 'AES256' }));
  return createNumbered(ApiMedia, { numberId: number._id, key, mime: String(mime || 'application/octet-stream').split(';')[0].trim().slice(0, 100), name: String(name).slice(0, 240), size: data.length, sha: crypto.createHash('sha256').update(data).digest('hex') });
}

async function fileOf(number, type, m) {
  need(m && typeof m === 'object' && (m.id || m.link), `${type}: give an id or a link`);
  let file;
  if (m.id) {
    const row = await ApiMedia.findOne({ _id: String(m.id), numberId: number._id }).lean();
    need(row, `${type}: no file with this id for this number`);
    file = { data: await openMedia(number, row), mime: row.mime, name: row.name };
  } else {
    try {
      file = await fetchFile(String(m.link), LIMITS[type]);
    } catch (err) {
      throw new ChatError(131053, 'Media upload error', `${type}: ${err.message}`);
    }
    file.mime = String(file.mime || '').split(';')[0].trim();
    file.name = decodeURIComponent(new URL(String(m.link)).pathname.split('/').pop() || '');
  }
  checkFile(type, file.mime, file.data.length);
  return { ...file, name: String(m.filename || file.name || type).slice(0, 240) };
}

const placeOf = (l) => {
  const [lat, lng] = [Number(l?.latitude), Number(l?.longitude)];
  need(Math.abs(lat) <= 90 && Math.abs(lng) <= 180, 'location: latitude and longitude are needed');
  return { lat, lng, label: [l.name, l.address].filter((x) => typeof x === 'string' && x).join(', ').slice(0, 300) };
};

/** What the app needs for a picture, a file or a place, from one part of the call. */
async function attach(number, type, value) {
  if (type === 'location') return { type, meta: placeOf(value) };
  const file = await fileOf(number, type, value);
  // Stickers are shown as pictures, so every version of the app can open them.
  return { type: type === 'sticker' ? 'image' : type, file };
}

async function interactive(number, i) {
  const extra = { v: 1, body: text(i?.body?.text, 1024, 'interactive.body.text'), buttons: [] };
  if (i.footer?.text) extra.footer = text(i.footer.text, 60, 'interactive.footer.text');
  const payloads = [];
  let more = {};
  if (i.header) {
    if (i.header.type === 'text') extra.header = text(i.header.text, 60, 'interactive.header.text');
    else {
      need(['image', 'video', 'document'].includes(i.header.type) && i.type !== 'list', 'interactive.header.type: text, image, video or document. A list can only have text');
      more = await attach(number, i.header.type, i.header[i.header.type]);
    }
  }
  const add = (kind, id, title, max, about) => {
    text(title, max, 'title');
    text(id, 256, 'id');
    need(!payloads.some((p) => p.id === id || p.title.toLowerCase() === title.trim().toLowerCase()), 'interactive.action: ids and titles must be different');
    payloads.push({ kind, id, title: title.trim(), ...(about ? { about: text(about, 72, 'description') } : {}) });
    extra.buttons.push({ type: 'reply', title: title.trim(), ...(about ? { about } : {}) });
  };
  const a = i.action || {};
  if (i.type === 'button') {
    need(Array.isArray(a.buttons) && a.buttons.length >= 1 && a.buttons.length <= 3, 'interactive.action.buttons: 1 to 3 buttons');
    for (const b of a.buttons) add('button', b?.reply?.id, b?.reply?.title, 20);
  } else if (i.type === 'list') {
    extra.list = text(a.button, 20, 'interactive.action.button');
    need(Array.isArray(a.sections) && a.sections.length >= 1 && a.sections.length <= 10, 'interactive.action.sections: 1 to 10 sections');
    for (const s of a.sections) {
      need(Array.isArray(s?.rows) && s.rows.length, 'interactive.action.sections: each section needs rows');
      for (const r of s.rows) add('list', r?.id, r?.title, 24, r?.description);
    }
    need(payloads.length <= 10, 'interactive.action.sections: 10 rows at most');
  } else if (i.type === 'cta_url') {
    const p = a.parameters || {};
    need(/^https?:\/\/\S+$/i.test(String(p.url)), 'interactive.action.parameters.url: a full web address');
    extra.buttons.push({ type: 'url', title: text(p.display_text, 20, 'interactive.action.parameters.display_text'), url: String(p.url).slice(0, 2000) });
  } else need(false, 'interactive.type: button, list or cta_url');
  return { type: 'text', ...more, extra, payloads, text: [extra.header, extra.body, extra.footer].filter(Boolean).join('\n\n') };
}

/** Puts a reaction of the business on a message, or takes it away with an empty emoji. */
export async function react(number, id, emoji) {
  const row = await ApiMessage.findOne({ _id: id, numberId: number._id }).lean();
  need(row, 'reaction.message_id: no such message');
  await Message.updateOne({ _id: id }, { $pull: { reactions: { userId: number.userId } } });
  if (emoji) await Message.updateOne({ _id: id }, { $push: { reactions: { userId: number.userId, emoji: String(emoji).slice(0, 16) } } });
  const [chat, doc] = await Promise.all([Chat.findById(row.chatId).lean(), Message.findById(id).lean()]);
  if (doc) emitToUsers(chat.participants.map((p) => p.userId), { t: 'message.updated', payload: serializeMessage(doc, row.userId) });
}

export async function sendGraph(number, body, app) {
  if (body.status === 'read') {
    need(await markRead(number, plainId(body.message_id)), 'message_id: no such message from a person');
    return { success: true };
  }
  need(['whatsapp', 'zupline', undefined].includes(body.messaging_product), 'messaging_product: zupline');
  need(typeof body.to === 'string' || typeof body.to === 'number', 'to: the full number of the person, with the country code');
  const user = await findPerson(body.to);
  if (!user) throw new ChatError(131026, 'Message undeliverable', 'This number does not use ZupLine');
  const type = body.type || 'text';
  let out;
  if (type === 'text') out = { text: text(body.text?.body, 4096, 'text.body') };
  else if (type === 'template') {
    const t = await fillTemplate(number.businessId, body.template);
    out = { ...(t.media ? await attach(number, t.media.type, t.media.value) : {}), text: t.text, extra: t.extra, payloads: t.payloads, template: t.template };
  } else if (LIMITS[type]) out = { ...(await attach(number, type, body[type])), text: text(body[type].caption, 1024, `${type}.caption`, true) };
  else if (type === 'location') out = await attach(number, type, body.location);
  else if (type === 'contacts') {
    need(Array.isArray(body.contacts) && body.contacts.length === 1, 'contacts: one contact in each message');
    const c = body.contacts[0];
    out = { type: 'contact', meta: { name: text(c?.name?.formatted_name, 120, 'contacts.name.formatted_name'), phone: text(c?.phones?.[0]?.phone, 30, 'contacts.phones.phone') } };
  } else if (type === 'interactive') out = await interactive(number, body.interactive);
  else if (type === 'reaction') {
    await react(number, plainId(body.reaction?.message_id), body.reaction?.emoji);
    return { messaging_product: body.messaging_product || 'zupline', contacts: [{ input: String(body.to), wa_id: waOf(user) }], messages: [{ id: body.reaction.message_id }] };
  } else need(false, 'type: text, template, image, video, audio, document, sticker, location, contacts, interactive or reaction');
  let replyTo = '';
  if (body.context?.message_id) {
    replyTo = plainId(body.context.message_id);
    need(await ApiMessage.exists({ _id: replyTo, numberId: number._id, userId: String(user._id) }), 'context.message_id: no such message in this chat');
  }
  const sent = await writeTo(number, user, { ...out, replyTo, app });
  if (out.template) await Template.updateOne({ _id: out.template._id }, { $inc: { sent: 1 } });
  return { messaging_product: body.messaging_product || 'zupline', contacts: [{ input: String(body.to), wa_id: sent.contact.wa }], messages: [{ id: messageId(sent.id), ...(out.template ? { message_status: 'accepted' } : {}) }] };
}
