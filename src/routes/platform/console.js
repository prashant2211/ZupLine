import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { env } from '../../config/env.js';
import { ApiMessage, AuthCode, BizNumber, Business, Delivery, Developer, DevApp, Grant, Install, Review, Template, Token, Usage } from '../../models/Platform.js';
import { User } from '../../models/User.js';
import { Company } from '../../models/Work.js';
import { noteActivity } from '../../services/admin/people.js';
import { s3 } from '../../services/media/s3.js';
import { createNumber, phoneOf, readObject, waOf, writeAsZupLine } from '../../services/platform/business.js';
import { CHAT_SCOPES, createNumbered, hashOf, hex, makeToken, roleIn, seal, secretText, SOCIAL_SCOPES, unseal, WORK_SCOPES } from '../../services/platform/core.js';
import { send, verifyGraphUrl, verifyWorkUrl } from '../../services/platform/hooks.js';
import { checkUrl } from '../../services/platform/net.js';
import { sendGraph } from '../../services/platform/outgoing.js';
import { createTemplate, editTemplate, templateView } from '../../services/platform/templates.js';
import { checkCode, closeWeb, needWeb, openWeb, sendCode, web, webError, WebError } from '../../services/platform/web.js';
import { uninstall } from '../../services/platform/workApps.js';

/** What the developer console asks and changes. */
const router = Router();
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const need = (ok, message, status = 400) => {
  if (!ok) throw new WebError(status, message);
};
const upload = (max) => (req, res, next) => multer({ storage: multer.memoryStorage(), limits: { fileSize: max, files: 1 } }).single('file')(req, res, (err) => (err ? webError(new WebError(400, err.code === 'LIMIT_FILE_SIZE' ? 'This file is too big' : 'The file could not be read'), res) : next()));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const webUrl = (v, name) => {
  if (!v) return '';
  const u = URL.canParse(v) ? new URL(v) : null;
  need(u && ['https:', 'http:'].includes(u.protocol) && v.length <= 500, `${name}: enter a full web address`);
  return v;
};
export const FIELDS = {
  chat: ['messages', 'message_template_status_update', 'phone_number_name_update'],
  social: ['comments', 'likes', 'follows'],
  work: ['app_mention', 'message.channels', 'message.groups', 'message.im', 'reaction_added', 'reaction_removed', 'member_joined_channel'],
};
const CATEGORIES = ['Business', 'Shopping', 'Education', 'Entertainment', 'Finance', 'Games', 'Health', 'Lifestyle', 'Messaging', 'News', 'Productivity', 'Travel', 'Utilities', 'Other'];

router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---------------------------------------------------------------- signing in

router.post('/login', web((req) => sendCode(req, req.body?.phone)));
router.post('/login/check', web(async (req, res) => {
  await openWeb(req, res, (await checkCode(req, req.body?.phone, req.body?.code))._id);
}));
router.post('/logout', web(closeWeb));

router.get('/icon/:id', web(async (req, res) => {
  const app = await DevApp.findById(req.params.id).select('iconKey').lean();
  need(app?.iconKey, 'No icon', 404);
  res.set({ 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=3600' });
  res.end(await readObject(app.iconKey));
}));

router.use(needWeb);

router.get('/me', web(async (req) => {
  const [d, asked] = await Promise.all([Developer.findById(String(req.user._id)).lean(), DevApp.find({ people: { $elemMatch: { userId: String(req.user._id), accepted: false } } }).select('name people').lean()]);
  return {
    user: { name: req.user.displayName, phone: `+${waOf(req.user)}` },
    developer: d && { name: d.name, email: d.email, company: d.company, website: d.website, country: d.country, blocked: d.blocked, blockNote: d.blockNote },
    invites: asked.map((a) => ({ id: a._id, name: a.name, role: a.people.find((p) => p.userId === String(req.user._id)).role })),
    lists: { fields: FIELDS, categories: CATEGORIES, social: SOCIAL_SCOPES, work: WORK_SCOPES },
  };
}));

router.post('/register', web(async (req) => {
  const b = req.body || {};
  const row = { name: str(b.name, 80), email: str(b.email, 120).toLowerCase(), company: str(b.company, 120), website: webUrl(str(b.website, 500), 'Website'), country: str(b.country, 60), use: str(b.use, 300) };
  need(row.name, 'Enter your name');
  need(EMAIL.test(row.email), 'Enter a correct email address');
  const old = await Developer.exists({ _id: String(req.user._id) });
  need(old || b.accept === true, 'Accept the platform terms to continue');
  await Developer.updateOne({ _id: String(req.user._id) }, { $set: row, ...(old ? {} : { $setOnInsert: { acceptedAt: new Date() } }) }, { upsert: true });
  if (!old) noteActivity('account', req.user._id, 'Became a developer');
}));

router.get('/connected', web(async (req) => {
  const rows = await Grant.find({ userId: String(req.user._id) }).lean();
  const apps = new Map((await DevApp.find({ _id: { $in: rows.map((g) => g.appId) } }).select('name site iconKey').lean()).map((a) => [a._id, a]));
  return { apps: rows.filter((g) => apps.has(g.appId)).map((g) => ({ id: g.appId, name: apps.get(g.appId).name, site: apps.get(g.appId).site, icon: Boolean(apps.get(g.appId).iconKey), scopes: g.scopes.map((s) => SOCIAL_SCOPES[s]?.title || s), since: g.createdAt })) };
}));
router.delete('/connected/:id', web(async (req) => {
  await Grant.deleteOne({ _id: `${req.params.id}:${req.user._id}` });
  await Token.deleteMany({ appId: req.params.id, userId: String(req.user._id), kind: 'user' });
}));

router.use(async (req, res, next) => {
  try {
    const d = await Developer.findById(String(req.user._id)).lean();
    need(d, 'Register as a developer first', 428);
    need(!d.blocked, `Your developer account is blocked. ${d.blockNote}`, 403);
    req.uid = d._id;
    next();
  } catch (err) {
    webError(err, res);
  }
});

router.post('/invites/:id', web(async (req) => {
  const me = { userId: req.uid, accepted: false };
  const done = req.body?.accept === true
    ? await DevApp.updateOne({ _id: req.params.id, people: { $elemMatch: me } }, { $set: { 'people.$.accepted': true } })
    : await DevApp.updateOne({ _id: req.params.id }, { $pull: { people: me } });
  need(done.modifiedCount, 'This invitation has ended', 404);
}));

// ---------------------------------------------------------------- apps

const short = (a, uid) => ({ id: a._id, name: a.name, products: a.products, live: a.live, blocked: a.blocked, icon: Boolean(a.iconKey), role: roleIn(a, uid), createdAt: a.createdAt });

router.get('/apps', web(async (req) => ({ apps: (await DevApp.find({ $or: [{ ownerId: req.uid }, { people: { $elemMatch: { userId: req.uid, accepted: true, role: { $ne: 'tester' } } } }] }).sort({ createdAt: -1 }).limit(200).lean()).map((a) => short(a, req.uid)) })));

const appName = (v) => {
  const name = str(v, 60);
  need(name.length >= 3, 'The name of the app is 3 to 60 characters');
  need(!/zup\s*line/i.test(name), 'The name cannot have ZupLine in it');
  return name;
};
router.post('/apps', web(async (req) => {
  need((await DevApp.countDocuments({ ownerId: req.uid })) < 30, 'You can have 30 apps');
  const email = str(req.body?.email, 120).toLowerCase();
  need(EMAIL.test(email), 'Enter a correct contact email');
  const products = [...new Set([].concat(req.body?.products || []))].filter((p) => Object.hasOwn(FIELDS, p));
  const app = await createNumbered(DevApp, { name: appName(req.body?.name), ownerId: req.uid, email, products, secret: seal(hex(16)) });
  noteActivity('account', req.uid, 'Created an app', app.name);
  return { id: app._id };
}));

router.param('app', async (req, res, next, id) => {
  try {
    const app = await DevApp.findById(id).lean();
    const role = app && roleIn(app, req.uid);
    need(role && role !== 'tester', 'This app does not exist', 404);
    need(req.method === 'GET' || !app.blocked, `This app is blocked. ${app.blockNote}`, 403);
    req.dev = app;
    req.role = role;
    next();
  } catch (err) {
    webError(err, res);
  }
});
const lead = (req) => need(['owner', 'admin'].includes(req.role), 'Only the owner or an admin of the app can do this', 403);

router.get('/apps/:app', web(async (req) => {
  const a = req.dev;
  const people = new Map((await User.find({ _id: { $in: [a.ownerId, ...a.people.map((p) => p.userId)] } }).select('displayName phone countryCode').lean()).map((u) => [String(u._id), u]));
  const who = (id, role, accepted) => ({ id, role, accepted, name: people.get(id)?.displayName || 'Deleted account', phone: people.get(id) ? `+${waOf(people.get(id))}` : '' });
  const reviews = await Review.find({ appId: a._id }).lean();
  return {
    ...short(a, req.uid), about: a.about, email: a.email, category: a.category, site: a.site, privacyUrl: a.privacyUrl, termsUrl: a.termsUrl, redirects: a.redirects, compat: a.compat, blockNote: a.blockNote,
    hooks: Object.fromEntries(Object.keys(FIELDS).map((p) => [p, { url: a.hooks?.[p]?.url || '', fields: a.hooks?.[p]?.fields || [] }])), bot: a.bot || {}, commands: a.commands,
    people: [who(a.ownerId, 'owner', true), ...a.people.map((p) => who(p.userId, p.role, p.accepted))],
    reviews: Object.fromEntries(reviews.map((r) => [r.permission, { state: r.state, note: r.note, why: r.why, steps: r.steps, video: r.video, at: r.updatedAt }])),
  };
}));

router.patch('/apps/:app', web(async (req) => {
  const b = req.body || {};
  const set = {};
  if (b.name !== undefined) set.name = appName(b.name);
  if (b.about !== undefined) set.about = str(b.about, 400);
  if (b.email !== undefined) need(EMAIL.test((set.email = str(b.email, 120).toLowerCase())), 'Enter a correct contact email');
  if (b.category !== undefined) need(!(set.category = str(b.category)) || CATEGORIES.includes(set.category), 'Choose a category');
  for (const [k, name] of [['site', 'Website'], ['privacyUrl', 'Privacy policy'], ['termsUrl', 'Terms']]) if (b[k] !== undefined) set[k] = webUrl(str(b[k], 500), name);
  if (typeof b.compat === 'boolean') set.compat = b.compat;
  if (b.redirects !== undefined) {
    set.redirects = [...new Set((Array.isArray(b.redirects) ? b.redirects : []).map((r) => str(r, 500)).filter(Boolean))];
    need(set.redirects.length <= 20, 'You can have 20 redirect addresses');
    for (const r of set.redirects) {
      const u = URL.canParse(r) ? new URL(r) : null;
      need(u && !u.hash && (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))), `${r}: use https, or http://localhost while you build`);
    }
  }
  if (b.bot !== undefined) {
    const scopes = [].concat(b.bot?.scopes || []).filter((s) => Object.hasOwn(WORK_SCOPES, s));
    const at = str(b.bot?.actionsUrl, 1000);
    if (at) need(!checkUrl(at).error, `Button address: ${checkUrl(at).error}`);
    set.bot = { name: str(b.bot?.name, 40), scopes, actionsUrl: at };
  }
  if (b.commands !== undefined) {
    set.commands = (Array.isArray(b.commands) ? b.commands : []).slice(0, 25).map((c) => ({ name: str(c?.name, 33).replace(/^\//, '').toLowerCase(), url: str(c?.url, 1000), about: str(c?.about, 100), hint: str(c?.hint, 100) }));
    for (const c of set.commands) {
      need(/^[a-z0-9_-]{1,32}$/.test(c.name), 'A command has small letters, numbers, - and _ only');
      need(!checkUrl(c.url).error, `/${c.name}: ${checkUrl(c.url).error}`);
      need(c.about, `/${c.name}: write what it does`);
    }
    need(new Set(set.commands.map((c) => c.name)).size === set.commands.length, 'Each command needs its own name');
  }
  await DevApp.updateOne({ _id: req.dev._id }, { $set: set });
}));

router.post('/apps/:app/icon', upload(5 * 1024 * 1024), web(async (req) => {
  need(req.file, 'Choose a picture');
  const data = await sharp(req.file.buffer, { limitInputPixels: 50_000_000 }).rotate().resize(256, 256, { fit: 'cover' }).webp({ quality: 88 }).toBuffer().catch(() => null);
  need(data, 'This picture cannot be used. Try a PNG or JPG');
  const iconKey = `platform/icons/${req.dev._id}/${hex(8)}`;
  await s3.send(new PutObjectCommand({ Bucket: env.aws.bucket, Key: iconKey, Body: data, ContentType: 'image/webp' }));
  await DevApp.updateOne({ _id: req.dev._id }, { $set: { iconKey } });
  if (req.dev.iconKey) await s3.send(new DeleteObjectCommand({ Bucket: env.aws.bucket, Key: req.dev.iconKey })).catch(() => {});
}));

router.post('/apps/:app/products', web(async (req) => {
  need(Object.hasOwn(FIELDS, str(req.body?.product)), 'Choose a product');
  await DevApp.updateOne({ _id: req.dev._id }, { $addToSet: { products: req.body.product } });
}));

router.post('/apps/:app/secret', web(async (req) => {
  lead(req);
  if (req.body?.renew !== true) return { secret: unseal(req.dev.secret).toString('utf8') };
  const secret = hex(16);
  await DevApp.updateOne({ _id: req.dev._id }, { $set: { secret: seal(secret) } });
  return { secret };
}));

router.post('/apps/:app/live', web(async (req) => {
  lead(req);
  const on = req.body?.on === true;
  if (on) {
    const missing = [[req.dev.privacyUrl, 'a privacy policy address'], [req.dev.category, 'a category'], [req.dev.about, 'a description'], [req.dev.iconKey, 'an icon']].filter(([v]) => !v).map(([, n]) => n);
    need(!missing.length, `Before the app goes live it needs ${missing.join(', ')}. Add this in Settings`);
  }
  await DevApp.updateOne({ _id: req.dev._id }, { $set: { live: on } });
}));

router.delete('/apps/:app', web(async (req) => {
  need(req.role === 'owner', 'Only the owner can delete the app', 403);
  need(str(req.body?.name) === req.dev.name, 'Write the name of the app exactly');
  const appId = req.dev._id;
  for (const i of await Install.find({ appId }).lean()) await uninstall(appId, i.companyId).catch(() => {});
  await Promise.all([Token.deleteMany({ appId }), AuthCode.deleteMany({ appId }), Grant.deleteMany({ appId }), Install.deleteMany({ appId }), Review.deleteMany({ appId }), Delivery.deleteMany({ appId }), Business.updateMany({ apps: appId }, { $pull: { apps: appId } })]);
  await DevApp.deleteOne({ _id: appId });
  noteActivity('account', req.uid, 'Deleted an app', req.dev.name);
}));

router.post('/apps/:app/people', web(async (req) => {
  lead(req);
  const role = str(req.body?.role);
  need(['admin', 'developer', 'tester'].includes(role), 'Choose a role');
  need(req.dev.people.length < 100, 'An app can have 100 people');
  const { findPerson } = await import('../../services/platform/business.js');
  const user = await findPerson(req.body?.phone);
  need(user, 'This number does not use ZupLine');
  const userId = String(user._id);
  need(userId !== req.dev.ownerId && !req.dev.people.some((p) => p.userId === userId), 'This person is already in the app');
  const done = await DevApp.updateOne({ _id: req.dev._id, 'people.userId': { $ne: userId } }, { $push: { people: { userId, role } } });
  if (done.modifiedCount) await writeAsZupLine(user, `${req.user.displayName || 'A developer'} invited you to the app "${req.dev.name}" as ${role}. To answer, open ${env.publicUrl || 'https://zupline.com'}/developers/console/`).catch(() => {});
}));
router.delete('/apps/:app/people/:user', web(async (req) => {
  if (req.params.user !== req.uid) lead(req);
  await DevApp.updateOne({ _id: req.dev._id }, { $pull: { people: { userId: req.params.user } } });
}));

router.get('/apps/:app/usage', web(async (req) => {
  const from = new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10);
  const rows = new Map((await Usage.find({ appId: req.dev._id, day: { $gte: from } }).lean()).map((u) => [u.day, u]));
  return { days: Array.from({ length: 30 }, (_, i) => new Date(Date.now() - (29 - i) * 86_400_000).toISOString().slice(0, 10)).map((day) => ({ day, calls: rows.get(day)?.calls || 0, fails: rows.get(day)?.fails || 0, messages: rows.get(day)?.messages || 0, events: rows.get(day)?.events || 0 })) };
}));

// ---------------------------------------------------------------- webhooks

router.put('/apps/:app/hooks/:product', web(async (req) => {
  const p = req.params.product;
  need(Object.hasOwn(FIELDS, p), 'Unknown product', 404);
  const url = str(req.body?.url, 1000);
  const fields = [].concat(req.body?.fields || []).filter((f) => FIELDS[p].includes(f));
  const old = req.dev.hooks?.[p] || {};
  if (!url) return void (await DevApp.updateOne({ _id: req.dev._id }, { $set: { [`hooks.${p}`]: { url: '', fields } } }));
  const verify = str(req.body?.verify, 200);
  if (url !== old.url || verify) {
    need(p === 'work' || verify, 'Enter a verify token. It can be any text you choose');
    const problem = p === 'work' ? await verifyWorkUrl(req.dev, url) : await verifyGraphUrl(url, verify);
    need(!problem, problem);
  }
  await DevApp.updateOne({ _id: req.dev._id }, { $set: { [`hooks.${p}`]: { url, fields, ...(p === 'work' ? {} : { verify: verify ? hashOf(verify) : old.verify }) } } });
}));

router.post('/apps/:app/hooks/:product/test', web(async (req) => {
  const p = req.params.product;
  const url = Object.hasOwn(FIELDS, p) && req.dev.hooks?.[p]?.url;
  need(url, 'Save an address first');
  const at = String(Math.floor(Date.now() / 1000));
  const value = { messaging_product: req.dev.compat ? 'whatsapp' : 'zupline', metadata: { display_phone_number: '888000000000', phone_number_id: '100000000000000' }, contacts: [{ profile: { name: 'Test person' }, wa_id: '910000000000' }], messages: [{ from: '910000000000', id: 'zlmid.dGVzdA', timestamp: at, type: 'text', text: { body: 'This is a test event' } }] };
  const body = {
    chat: { object: `${req.dev.compat ? 'whatsapp' : 'zupline'}_business_account`, entry: [{ id: '0', changes: [{ field: 'messages', value }] }] },
    social: { object: req.dev.compat ? 'instagram' : 'zupline_social', entry: [{ id: '0', time: Number(at), changes: [{ field: 'comments', value: { id: '0', text: 'This is a test event', from: { id: '0', username: 'test' }, media: { id: '0' } } }] }] },
    work: { team_id: 'T0', api_app_id: req.dev._id, type: 'event_callback', event_id: 'Ev0', event_time: Number(at), event: { type: 'app_mention', user: 'U0', text: 'This is a test event', ts: `${at}.000100`, channel: 'C0' } },
  }[p];
  await send(req.dev, { product: p, event: 'test', url, body });
}));

router.get('/apps/:app/deliveries', web(async (req) => {
  const q = { appId: req.dev._id, ...(['waiting', 'sent', 'failed'].includes(req.query.state) ? { state: req.query.state } : {}), ...(/^\d{20}$/.test(req.query.before) ? { _id: { $lt: req.query.before } } : {}) };
  const rows = await Delivery.find(q).sort({ _id: -1 }).limit(51).lean();
  return { rows: rows.slice(0, 50).map((d) => ({ id: d._id, product: d.product, event: d.event, url: d.url, state: d.state, code: d.code || 0, error: d.error || '', tries: d.tries, ms: d.ms || 0, at: d.createdAt, nextAt: d.state === 'waiting' ? d.nextAt : null })), next: rows.length > 50 ? rows[49]._id : null };
}));
router.post('/apps/:app/deliveries/:id', web(async (req) => {
  const done = await Delivery.updateOne({ _id: req.params.id, appId: req.dev._id, state: 'waiting' }, { $set: { nextAt: new Date() } });
  need(done.modifiedCount, 'This event cannot be sent again. Its content was removed', 409);
}));

// ---------------------------------------------------------------- Chat: business, numbers, templates, tokens

const bizOf = async (req, id) => {
  const biz = await Business.findOne({ _id: str(id), apps: req.dev._id }).lean();
  need(biz, 'This business does not exist', 404);
  return biz;
};
const numOf = async (req) => {
  const n = await BizNumber.findById(req.params.number).lean();
  need(n && !n.official, 'This number does not exist', 404);
  await bizOf(req, n.businessId);
  return n;
};

router.get('/apps/:app/chat', web(async (req) => {
  const list = await Business.find({ apps: req.dev._id }).lean();
  const others = await Business.find({ ownerId: req.uid, apps: { $ne: req.dev._id } }).select('name').lean();
  const numbers = await BizNumber.find({ businessId: { $in: list.map((b) => b._id) } }).sort({ createdAt: 1 }).lean();
  const day = new Date().toISOString().slice(0, 10);
  const sent = new Map((await ApiMessage.aggregate([{ $match: { numberId: { $in: numbers.map((n) => n._id) }, day } }, { $group: { _id: { n: '$numberId', out: '$out' }, c: { $sum: 1 } } }])).map((r) => [`${r._id.n}:${r._id.out}`, r.c]));
  return {
    businesses: list.map((b) => ({ id: b._id, name: b.name, mine: b.ownerId === req.uid, blocked: b.blocked, blockNote: b.blockNote, check: { ...b.check, papers: (b.check?.papers || []).map((p) => ({ name: p.name, size: p.size })) } })),
    others: others.map((b) => ({ id: b._id, name: b.name })),
    numbers: numbers.map((n) => ({ id: n._id, businessId: n.businessId, name: n.name, phone: phoneOf(n), test: n.test, state: n.state, note: n.note, tier: n.tier, profile: n.profile || {}, recipients: n.recipients, bot: n.bot?.hash ? { url: n.bot.url || '', commands: n.bot.commands || [] } : null, today: { sent: sent.get(`${n._id}:true`) || 0, got: sent.get(`${n._id}:false`) || 0 } })),
  };
}));

/** A new business comes with a test number and a template that is already approved, so the first message takes minutes. */
router.post('/apps/:app/chat/business', web(async (req) => {
  lead(req);
  if (req.body?.id) {
    const done = await Business.updateOne({ _id: str(req.body.id), ownerId: req.uid }, { $addToSet: { apps: req.dev._id } });
    need(done.matchedCount, 'This business does not exist', 404);
    return;
  }
  const name = appName(req.body?.name);
  need((await Business.countDocuments({ ownerId: req.uid })) < 10, 'You can have 10 businesses');
  const biz = await createNumbered(Business, { ownerId: req.uid, name, apps: [req.dev._id] });
  await createNumber({ businessId: biz._id, name: `${name} (test)`, test: true });
  await createNumbered(Template, { businessId: biz._id, name: 'hello_world', language: 'en_US', category: 'UTILITY', state: 'APPROVED', by: 'ZupLine', decidedAt: new Date(), parts: [{ type: 'HEADER', format: 'TEXT', text: 'Hello World' }, { type: 'BODY', text: 'Welcome! This message was sent with the ZupLine Chat API. It shows that your app works.' }, { type: 'FOOTER', text: 'ZupLine for Developers' }] });
  return { id: biz._id };
}));

router.post('/apps/:app/business/:id/papers', upload(10 * 1024 * 1024), web(async (req) => {
  lead(req);
  const biz = await bizOf(req, req.params.id);
  need(['none', 'rejected'].includes(biz.check.state), 'This business is already in review', 409);
  need((biz.check.papers || []).length < 5, 'Up to 5 papers');
  const kind = req.file && (req.file.buffer.subarray(0, 5).toString('latin1') === '%PDF-' ? 'pdf' : (await sharp(req.file.buffer).metadata().catch(() => null))?.format);
  need(['pdf', 'png', 'jpeg', 'webp'].includes(kind), 'Send a PDF, PNG or JPG');
  const key = `platform/papers/${biz._id}/${hex(16)}`;
  await s3.send(new PutObjectCommand({ Bucket: env.aws.bucket, Key: key, Body: req.file.buffer, ContentType: kind === 'pdf' ? 'application/pdf' : `image/${kind}`, ServerSideEncryption: 'AES256' }));
  await Business.updateOne({ _id: biz._id }, { $push: { 'check.papers': { key, name: str(req.file.originalname, 120) || `paper.${kind}`, size: req.file.size } } });
}));

router.post('/apps/:app/business/:id/check', web(async (req) => {
  lead(req);
  const biz = await bizOf(req, req.params.id);
  need(['none', 'rejected'].includes(biz.check.state), 'This business is already in review', 409);
  const b = req.body || {};
  const set = { legalName: str(b.legalName, 160), regNo: str(b.regNo, 60), address: str(b.address, 300), country: str(b.country, 60), website: webUrl(str(b.website, 500), 'Website'), email: str(b.email, 120) };
  need(set.legalName && set.regNo && set.address && set.country, 'Fill in the legal name, registration number, address and country');
  need(EMAIL.test(set.email), 'Enter a correct business email');
  need(biz.check.papers?.length, 'Add at least one registration paper');
  await Business.updateOne({ _id: biz._id }, { $set: { ...Object.fromEntries(Object.entries(set).map(([k, v]) => [`check.${k}`, v])), 'check.state': 'pending', 'check.note': '', 'check.at': new Date() } });
}));

router.post('/apps/:app/chat/numbers', web(async (req) => {
  lead(req);
  const biz = await bizOf(req, req.body?.businessId);
  need(!biz.blocked, 'This business is blocked', 403);
  need((await BizNumber.countDocuments({ businessId: biz._id, test: false })) < (biz.check.state === 'approved' ? 20 : 2), 'Verify the business to add more numbers');
  await createNumber({ businessId: biz._id, name: appName(req.body?.name) });
}));

router.post('/apps/:app/numbers/:number/recipients', web(async (req) => {
  const n = await numOf(req);
  need(n.test, 'Only a test number has recipients');
  need(n.recipients.length < 5, 'A test number can have 5 recipients. Remove one first');
  await sendCode(req, req.body?.phone, `to-${n._id}`);
}));
router.post('/apps/:app/numbers/:number/recipients/check', web(async (req) => {
  const n = await numOf(req);
  const user = await checkCode(req, req.body?.phone, req.body?.code, `to-${n._id}`);
  await BizNumber.updateOne({ _id: n._id, 'recipients.userId': { $ne: String(user._id) }, 'recipients.4': { $exists: false } }, { $push: { recipients: { userId: String(user._id), phone: waOf(user) } } });
}));
router.delete('/apps/:app/numbers/:number/recipients/:user', web(async (req) => {
  await BizNumber.updateOne({ _id: (await numOf(req))._id }, { $pull: { recipients: { userId: req.params.user } } });
}));

/** The token of the Bot API. It is shown once, and a new one ends the old one. */
router.post('/apps/:app/numbers/:number/bot', web(async (req) => {
  lead(req);
  const n = await numOf(req);
  const token = `${n._id}:${secretText(26)}`;
  await BizNumber.updateOne({ _id: n._id }, { $set: { 'bot.hash': hashOf(token) } });
  return { token };
}));
router.delete('/apps/:app/numbers/:number/bot', web(async (req) => {
  lead(req);
  await BizNumber.updateOne({ _id: (await numOf(req))._id }, { $unset: { bot: 1 } });
}));

router.post('/apps/:app/numbers/:number/send', web(async (req) => {
  const n = await numOf(req);
  const b = req.body || {};
  return { sent: await sendGraph(n, { messaging_product: 'zupline', to: b.to, ...(b.template ? { type: 'template', template: b.template } : { type: 'text', text: { body: b.text } }) }, req.dev) };
}));

router.get('/apps/:app/templates', web(async (req) => {
  const list = (await Business.find({ apps: req.dev._id }).select('_id').lean()).map((b) => b._id);
  return { templates: (await Template.find({ businessId: { $in: list } }).sort({ updatedAt: -1 }).limit(500).lean()).map((t) => ({ ...templateView(t), businessId: t.businessId, sent: t.sent, note: t.note, at: t.updatedAt })) };
}));
router.post('/apps/:app/templates', web(async (req) => {
  await createTemplate((await bizOf(req, req.body?.businessId))._id, req.body);
}));
const tplOf = async (req) => {
  const t = await Template.findById(req.params.id).lean();
  need(t, 'This template does not exist', 404);
  await bizOf(req, t.businessId);
  return t;
};
router.put('/apps/:app/templates/:id', web(async (req) => {
  await editTemplate(await tplOf(req), req.body || {});
}));
router.delete('/apps/:app/templates/:id', web(async (req) => {
  await Template.deleteOne({ _id: (await tplOf(req))._id });
}));

router.get('/apps/:app/tokens', web(async (req) => {
  const rows = await Token.find({ appId: req.dev._id, kind: { $in: ['system', 'work', 'hook'] }, name: { $ne: 'respond' } }).sort({ createdAt: -1 }).limit(200).lean();
  const names = new Map((await Company.find({ _id: { $in: rows.map((t) => t.companyId).filter(Boolean) } }).select('name').lean()).map((c) => [c._id, c.name]));
  return { tokens: rows.map((t) => ({ id: t._id, kind: t.kind, name: t.name, tail: t.tail, company: names.get(t.companyId) || '', scopes: t.scopes, usedAt: t.usedAt || null, expiresAt: t.expiresAt || null, createdAt: t.createdAt })) };
}));
router.post('/apps/:app/tokens', web(async (req) => {
  const biz = await bizOf(req, req.body?.businessId);
  const lasting = req.body?.kind === 'system';
  if (lasting) {
    lead(req);
    need(str(req.body?.name, 60), 'Give the token a name, such as "Shop server"');
    need((await Token.countDocuments({ appId: req.dev._id, kind: 'system' })) < 20, 'You can have 20 permanent tokens');
  } else await Token.deleteMany({ appId: req.dev._id, userId: req.uid, kind: 'temp' });
  const token = await makeToken({ kind: lasting ? 'system' : 'temp', appId: req.dev._id, userId: req.uid, businessId: biz._id, scopes: CHAT_SCOPES, name: str(req.body?.name, 60), ...(lasting ? {} : { expiresAt: new Date(Date.now() + 86_400_000) }) }, { prefix: 'ZLA' });
  return { token };
}));
router.delete('/apps/:app/tokens/:id', web(async (req) => {
  lead(req);
  const t = await Token.findOneAndDelete({ _id: req.params.id, appId: req.dev._id, kind: { $in: ['system', 'hook'] } }).lean();
  need(t, 'This token has ended already', 404);
}));

// ---------------------------------------------------------------- app review

router.post('/apps/:app/reviews', web(async (req) => {
  lead(req);
  const permission = str(req.body?.permission);
  need(SOCIAL_SCOPES[permission] && !SOCIAL_SCOPES[permission].open, 'This permission needs no review');
  need(req.dev.privacyUrl && req.dev.iconKey && req.dev.about, 'Add an icon, a description and a privacy policy in Settings first');
  const set = { why: str(req.body?.why, 2000), steps: str(req.body?.steps, 3000), video: webUrl(str(req.body?.video, 500), 'Video') };
  need(set.why.length >= 40, 'Write in a few sentences how your app uses this permission');
  need(set.steps.length >= 20, 'Write how we can try it, step by step');
  const _id = `${req.dev._id}:${permission}`;
  const old = await Review.findById(_id).lean();
  need(!old || old.state === 'rejected', 'This permission is already in review or approved', 409);
  await Review.updateOne({ _id }, { $set: { ...set, appId: req.dev._id, permission, by: req.uid, state: 'pending', note: '' } }, { upsert: true });
}));

export default router;
