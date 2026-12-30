import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { Router } from 'express';
import multer from 'multer';
import { env } from '../../config/env.js';
import { ApiMedia, BizNumber, Business, DevApp, Template } from '../../models/Platform.js';
import { User } from '../../models/User.js';
import { s3 } from '../../services/media/s3.js';
import { ChatError, openMedia, phoneOf } from '../../services/platform/business.js';
import { countUse, limiter, readAppToken, readToken, tokenOf } from '../../services/platform/core.js';
import { keepFile, MAX_FILE, sendGraph } from '../../services/platform/outgoing.js';
import { createTemplate, editTemplate, templateView } from '../../services/platform/templates.js';

/** The Chat API, in the shape of the WhatsApp Cloud API. Mounted at /graph, with or without a version. */
const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE, files: 1, fields: 10 } });
const calls = limiter(100, 200);

export function graphError(res, err) {
  const known = err instanceof ChatError;
  if (!known) console.error('[graph]', err.message);
  const code = known ? err.code : 1;
  return res.status(known ? err.status : 500).json({
    error: {
      message: known ? `(#${code}) ${err.message}` : 'An unknown error occurred', type: code === 190 ? 'OAuthException' : 'ZupLineApiException', code,
      ...(known && err.details ? { error_data: { messaging_product: 'zupline', details: err.details } } : {}), fbtrace_id: res.getHeader('X-ZupLine-Request-Id'),
    },
  });
}
const h = (fn) => async (req, res, next) => {
  try {
    const out = await fn(req, res, next);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (err) {
    countUse(req.platform?.app._id, 'fails');
    graphError(res, err);
  }
};
const noAccess = () => new ChatError(100, 'Unsupported request', 'It does not exist, or this token may not use it', 404);

/** Fills req.platform. Social uses it too. */
export const withToken = h(async (req, res, next) => {
  const token = tokenOf(req);
  if (!token) throw new ChatError(190, 'An access token is required', 'Send it as Authorization: Bearer <token>', 401);
  const row = await readToken(token);
  if (!row) throw new ChatError(190, 'Invalid access token', 'It has ended, was removed, or is not complete', 401);
  if (!calls(row.app._id)) throw new ChatError(4, 'Application request limit reached', 'Slow down and try again', 429);
  countUse(row.app._id, 'calls');
  req.platform = row;
  next();
});

const CHAT_KINDS = ['temp', 'system'];
async function businessFor(req, id, scope) {
  const t = req.platform;
  if (!CHAT_KINDS.includes(t.kind) || t.businessId !== id) return null;
  if (!t.scopes.includes(scope)) throw new ChatError(10, 'Permission denied', `This token does not have ${scope}`, 403);
  const biz = await Business.findById(id).lean();
  if (!biz || !biz.apps.includes(t.app._id)) return null;
  if (biz.blocked) throw new ChatError(368, 'Temporarily blocked for policies violations', biz.blockNote, 403);
  return biz;
}
async function numberFor(req, id, scope = 'business_messaging') {
  const n = await BizNumber.findById(String(id)).lean();
  return n && !n.official && (await businessFor(req, n.businessId, scope)) ? n : null;
}
const must = (v) => {
  if (!v) throw noAccess();
  return v;
};

const numberView = (n) => ({
  id: n._id, display_phone_number: phoneOf(n), verified_name: n.name, name_status: { connected: 'APPROVED', pending: 'PENDING_REVIEW', rejected: 'DECLINED', off: 'NONE' }[n.state],
  status: n.state === 'connected' ? 'CONNECTED' : n.state.toUpperCase(), quality_rating: 'UNKNOWN', messaging_limit_tier: `TIER_${n.tier}`, account_mode: n.test ? 'SANDBOX' : 'LIVE',
});
const base = (req) => `${req.protocol}://${req.get('host')}/backend/graph/v1.0`;
const mediaView = (req, m) => ({ messaging_product: 'zupline', id: m._id, url: `${base(req)}/${m._id}/download`, mime_type: m.mime, sha256: m.sha || undefined, file_size: m.size });

router.get('/debug_token', h(async (req) => {
  const app = (await readAppToken(tokenOf(req))) || (await readToken(tokenOf(req)))?.app;
  if (!app) throw new ChatError(190, 'Invalid access token', 'Use app id|app secret, or a token of the app', 401);
  const t = await readToken(String(req.query.input_token || ''));
  if (!t || t.app._id !== app._id) return { data: { is_valid: false, scopes: [] } };
  const sec = (d) => (d ? Math.floor(new Date(d) / 1000) : 0);
  return { data: { app_id: app._id, application: app.name, type: t.kind === 'user' ? 'USER' : 'SYSTEM_USER', is_valid: true, scopes: t.scopes, issued_at: sec(t.createdAt), expires_at: sec(t.expiresAt), ...(t.profileId ? { user_id: t.profileId } : {}) } };
}));

router.param('id', (req, res, next, id) => (/^\d{15}$/.test(id) ? next() : next('route')));

router.post('/:id/messages', withToken, h(async (req) => sendGraph(must(await numberFor(req, req.params.id)), req.body || {}, req.platform.app)));

router.post('/:id/media', withToken, h(async (req, _res, next) => {
  req.number = await numberFor(req, req.params.id);
  next(req.number ? undefined : 'route'); // Social has /media too
}), (req, res, next) => upload.single('file')(req, res, (err) => (err ? graphError(res, new ChatError(131053, 'Media upload error', err.message)) : next())), h(async (req) => {
  if (!req.file) throw new ChatError(100, 'Invalid parameter', 'file: send the file as multipart/form-data');
  return { id: (await keepFile(req.number, { data: req.file.buffer, mime: req.body.type || req.file.mimetype, name: req.file.originalname }))._id };
}));

router.get('/:id/download', withToken, h(async (req, res) => {
  const m = must(await ApiMedia.findById(req.params.id).lean());
  const data = await openMedia(must(await numberFor(req, m.numberId)), m);
  // A file from a stranger must never run as a page of this site.
  res.set({ 'Content-Type': m.mime || 'application/octet-stream', 'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' });
  res.end(data);
}));

for (const path of ['/:id/business_profile', '/:id/whatsapp_business_profile']) {
  router.get(path, withToken, h(async (req) => ({ data: [{ messaging_product: 'zupline', ...must(await numberFor(req, req.params.id)).profile }] })));
  router.post(path, withToken, h(async (req) => {
    const n = must(await numberFor(req, req.params.id, 'business_management'));
    const set = {};
    for (const [k, max] of [['about', 139], ['description', 512], ['address', 256], ['email', 128], ['vertical', 60]]) {
      if (req.body?.[k] === undefined) continue;
      if (typeof req.body[k] !== 'string' || req.body[k].length > max) throw new ChatError(100, 'Invalid parameter', `${k}: up to ${max} characters`);
      set[`profile.${k}`] = req.body[k];
    }
    if (req.body?.websites !== undefined) {
      if (!Array.isArray(req.body.websites) || req.body.websites.length > 2 || req.body.websites.some((w) => !/^https?:\/\/\S{3,250}$/i.test(String(w)))) throw new ChatError(100, 'Invalid parameter', 'websites: up to 2 full web addresses');
      set['profile.websites'] = req.body.websites.map(String);
    }
    await BizNumber.updateOne({ _id: n._id }, { $set: set });
    if (set['profile.about']) await User.updateOne({ _id: n.userId }, { $set: { about: set['profile.about'] } });
    return { success: true };
  }));
}

router.get('/:id/phone_numbers', withToken, h(async (req) => {
  const biz = must(await businessFor(req, req.params.id, 'business_management'));
  return { data: (await BizNumber.find({ businessId: biz._id, official: false }).lean()).map(numberView) };
}));

router.route('/:id/subscribed_apps').all(withToken, h(async (req, _res, next) => {
  req.biz = must(await businessFor(req, req.params.id, 'business_management'));
  next();
})).get(h(async (req) => ({ data: (await DevApp.find({ _id: { $in: req.biz.apps } }).select('name').lean()).map((a) => ({ whatsapp_business_api_data: { id: a._id, name: a.name } })) })))
  .post(h(async () => ({ success: true })));

router.get('/:id/message_templates', withToken, h(async (req) => {
  const biz = must(await businessFor(req, req.params.id, 'business_management'));
  const q = { businessId: biz._id };
  for (const [k, f] of [['name', 'name'], ['status', 'state'], ['language', 'language'], ['category', 'category']]) if (typeof req.query[k] === 'string') q[f] = req.query[k];
  if (typeof req.query.after === 'string') q._id = { $gt: req.query.after };
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
  const rows = await Template.find(q).sort({ _id: 1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  return { data: page.map(templateView), paging: rows.length > limit ? { cursors: { after: page.at(-1)._id } } : {} };
}));
router.post('/:id/message_templates', withToken, h(async (req) => {
  const t = await createTemplate(must(await businessFor(req, req.params.id, 'business_management'))._id, req.body);
  return { id: t._id, status: t.state, category: t.category };
}));
router.delete('/:id/message_templates', withToken, h(async (req) => {
  const biz = must(await businessFor(req, req.params.id, 'business_management'));
  if (typeof req.query.name !== 'string') throw new ChatError(100, 'Invalid parameter', 'name: which template to delete');
  const gone = await Template.deleteMany({ businessId: biz._id, name: req.query.name, ...(typeof req.query.hsm_id === 'string' ? { _id: req.query.hsm_id } : {}) });
  if (!gone.deletedCount) throw noAccess();
  return { success: true };
}));

/** One thing by its id: a number, a file, a template or a business. Anything else is for Social. */
router.route('/:id').all(withToken).get(h(async (req, _res, next) => {
  const { id } = req.params;
  const n = await numberFor(req, id);
  if (n) return numberView(n);
  const m = await ApiMedia.findById(id).lean();
  if (m) return mediaView(req, must((await numberFor(req, m.numberId)) && m));
  const t = await Template.findById(id).lean();
  if (t) return templateView(must((await businessFor(req, t.businessId, 'business_management')) && t));
  const biz = await businessFor(req, id, 'business_management');
  if (biz) return { id: biz._id, name: biz.name, business_verification_status: { none: 'not_verified', approved: 'verified' }[biz.check.state] || biz.check.state };
  next();
})).post(h(async (req, _res, next) => {
  const t = await Template.findById(req.params.id).lean();
  if (!t) return void next();
  must(await businessFor(req, t.businessId, 'business_management'));
  await editTemplate(t, req.body || {});
  return { success: true };
})).delete(h(async (req, _res, next) => {
  const m = await ApiMedia.findById(req.params.id).lean();
  if (!m) return void next();
  must(await numberFor(req, m.numberId));
  // What a person sent stays in their chat. Only files the app uploaded are removed from storage.
  if (!m.chatUserId) await s3.send(new DeleteObjectCommand({ Bucket: env.aws.bucket, Key: m.key }));
  await ApiMedia.deleteOne({ _id: m._id });
  return { success: true };
}));

export default router;
