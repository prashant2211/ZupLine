import crypto from 'crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { AuthCode, Container, Grant, Token } from '../../models/Platform.js';
import { Comment, Post, Save, SocialProfile } from '../../models/Social.js';
import { User } from '../../models/User.js';
import { s3 } from '../../services/media/s3.js';
import { ChatError } from '../../services/platform/business.js';
import { appWithSecret, countUse, createNumbered, hashOf, makeToken, readToken, same, tokenOf } from '../../services/platform/core.js';
import { fetchFile } from '../../services/platform/net.js';
import { MAX_BYTES, mediaLink } from '../../services/social/media.js';
import { graphError, withToken } from './graph.js';

/**
 * The Social API, in the shape of the Instagram and Facebook Graph APIs. What it does goes through
 * the same routes as the phone app, as the person who allowed it, so every rule of the app holds.
 */
const router = Router();
const HOUR = 3_600_000;
const bad = (details) => new ChatError(100, 'Invalid parameter', details);
const gone = () => new ChatError(100, 'Unsupported request', 'It does not exist, or this token may not use it', 404);
const str = (v) => (typeof v === 'string' ? v : '');
const both = (req) => ({ ...req.query, ...req.body });
const h = (fn) => async (req, res, next) => {
  try {
    const out = await fn(req, res, next);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (err) {
    countUse(req.platform?.app._id, 'fails');
    graphError(res, err);
  }
};

// ---------------------------------------------------------------- signing in

router.get('/dialog/oauth', (req, res) => {
  const q = new URLSearchParams(Object.entries(req.query).filter(([, v]) => typeof v === 'string'));
  q.set('product', 'social');
  res.redirect(`/developers/authorize/?${q}`);
});

export async function takeCode(app, { code, redirect_uri: redirect, code_verifier: verifier }) {
  const row = str(code) ? await AuthCode.findOneAndDelete({ _id: hashOf(code) }).lean() : null;
  if (!row || row.appId !== app._id || row.expiresAt < new Date()) return null;
  if (str(redirect) ? row.redirect !== redirect : app.redirects.length !== 1) return null;
  if (row.challenge && !same(crypto.createHash('sha256').update(str(verifier)).digest('base64url'), row.challenge)) return null;
  return row;
}
const LONG = 60 * 86_400;
const userToken = async (fields, secs) => ({ access_token: await makeToken({ ...fields, kind: 'user', expiresAt: new Date(Date.now() + secs * 1000) }, { prefix: 'ZLU' }), token_type: 'bearer', expires_in: secs });
const copyOf = (t) => ({ appId: t.app._id, userId: t.userId, profileId: t.profileId, scopes: t.scopes });

router.all('/oauth/access_token', h(async (req) => {
  const q = both(req);
  const app = await appWithSecret(str(q.client_id), str(q.client_secret));
  if (!app) throw new ChatError(101, 'Error validating application', 'Check client_id and client_secret', 400);
  if (q.grant_type === 'client_credentials') return { access_token: `${app._id}|${q.client_secret}`, token_type: 'bearer' };
  if (['fb_exchange_token', 'ig_exchange_token'].includes(q.grant_type)) {
    const t = await readToken(str(q.fb_exchange_token) || str(q.access_token));
    if (!t || t.kind !== 'user' || t.app._id !== app._id) throw new ChatError(190, 'Invalid access token', '', 401);
    return userToken(copyOf(t), LONG);
  }
  const row = await takeCode(app, q);
  if (!row || row.companyId) throw new ChatError(100, 'This authorization code cannot be used', 'It works once, for 10 minutes, with the same redirect_uri');
  const p = await SocialProfile.findOne({ userId: row.userId }).lean();
  if (!p) throw gone();
  return { ...(await userToken({ appId: app._id, userId: row.userId, profileId: p._id, scopes: row.scopes }, 3600)), user_id: p._id, permissions: row.scopes };
}));
const refresh = h(async (req) => {
  const t = await readToken(tokenOf(req));
  if (!t || t.kind !== 'user') throw new ChatError(190, 'Invalid access token', '', 401);
  if (Date.now() - new Date(t.createdAt) < 24 * HOUR) throw bad('A token can be renewed when it is at least 24 hours old');
  return userToken(copyOf(t), LONG);
});
router.get('/refresh_access_token', refresh);

// ---------------------------------------------------------------- the person behind the token

const person = [withToken, h(async (req, _res, next) => {
  const t = req.platform;
  if (t.kind !== 'user') throw gone();
  const [grant, user] = await Promise.all([Grant.findById(`${t.app._id}:${t.userId}`).lean(), User.findById(t.userId).lean()]);
  if (!grant || !user) throw new ChatError(190, 'Invalid access token', 'The person removed this app', 401);
  req.scopes = t.scopes.filter((s) => grant.scopes.includes(s));
  req.me = t.profileId;
  // Good for one minute, and only used on this machine.
  const pass = jwt.sign({ sub: user._id, phone: user.phone, partition: user.tenantPartition }, env.jwtSecret, { expiresIn: 60 });
  req.app_ = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${env.port}/api/social${path}`, { method, headers: { authorization: `Bearer ${pass}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const out = await r.json().catch(() => null);
    if (!r.ok) throw new ChatError({ 404: 100, 429: 4, 403: 10 }[r.status] || 100, out?.error || 'It did not work', '', r.status >= 500 ? 502 : r.status);
    return out;
  };
  next();
})];
const need = (req, scope) => {
  if (!req.scopes.includes(scope)) throw new ChatError(10, 'Permission denied', `This needs the permission ${scope}`, 403);
};
const isMe = (req) => ['me', req.me].includes(req.params.id);
const fields = (req, all, few) => {
  const want = str(req.query.fields) ? str(req.query.fields).replace(/\{[^}]*\}/g, '').split(',').map((s) => s.trim()) : few;
  return Object.fromEntries(['id', ...want].filter((k) => all[k] !== undefined && all[k] !== null).map((k) => [k, all[k]]));
};

const TYPE = (p) => (p.media.length > 1 ? 'CAROUSEL_ALBUM' : p.media[0]?.type === 'video' ? 'VIDEO' : 'IMAGE');
const postAll = (p) => ({
  id: p.id, caption: p.caption, media_type: TYPE(p), media_product_type: p.kind === 'reel' ? 'REELS' : 'FEED', media_url: p.media[0]?.url, thumbnail_url: p.media[0]?.type === 'video' ? p.media[0].thumb : undefined,
  timestamp: p.createdAt, username: p.author?.username, like_count: p.likes, comments_count: p.comments, is_comment_enabled: !p.commentsOff, status: p.state,
  children: p.media.length > 1 ? { data: p.media.map((m, i) => ({ id: `${p.id}_${i}`, media_type: m.type.toUpperCase(), media_url: m.url })) } : undefined,
});
const commentAll = (c) => ({ id: c.id, text: c.text, timestamp: c.createdAt, username: c.author?.username, from: c.author ? { id: c.author.id, username: c.author.username } : undefined, like_count: c.likes, parent_id: c.parentId || undefined });
const COMMENT = ['text', 'timestamp', 'username', 'from', 'like_count', 'parent_id'];

async function ownPost(req, id) {
  const p = /^\d{20}$/.test(id) ? await Post.findOne({ _id: id, authorId: req.me }).lean() : null;
  if (!p) throw gone();
  return p;
}
/** A comment the person wrote, or one under their post. */
async function commentOf(req) {
  const c = await Comment.findById(req.params.id).lean();
  const p = c && (await Post.findById(c.postId).lean());
  return p && [c.authorId, p.authorId].includes(req.me) ? { c, p } : null;
}

router.get('/me/permissions', person, h(async (req) => ({ data: req.scopes.map((permission) => ({ permission, status: 'granted' })) })));
router.delete('/me/permissions', person, h(async (req) => {
  await Grant.deleteOne({ _id: `${req.platform.app._id}:${req.platform.userId}` });
  await Token.deleteMany({ appId: req.platform.app._id, userId: req.platform.userId, kind: 'user' });
  return { success: true };
}));

router.get('/:id/media', person, h(async (req) => {
  need(req, 'basic');
  if (!isMe(req)) throw gone();
  const q = { authorId: req.me, ...(/^\d{20}$/.test(req.query.after) ? { _id: { $lt: req.query.after } } : {}) };
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 50);
  const rows = await Post.find(q).sort({ _id: -1 }).limit(limit + 1).select('_id').lean();
  const data = await Promise.all(rows.slice(0, limit).map(async (r) => fields(req, postAll((await req.app_('GET', `/posts/${r._id}`)).post), ['caption', 'media_type', 'media_url', 'timestamp'])));
  return { data, paging: rows.length > limit ? { cursors: { after: data.at(-1).id } } : {} };
}));

router.post('/:id/media', person, h(async (req) => {
  need(req, 'content_publish');
  if (!isMe(req)) throw gone();
  const b = both(req);
  const base = { profileId: req.me, appId: req.platform.app._id, caption: str(b.caption).slice(0, 2200), audience: str(b.audience) || 'everyone' };
  const type = str(b.media_type).toUpperCase();
  if ((await Container.countDocuments({ profileId: req.me, createdAt: { $gt: new Date(Date.now() - 24 * HOUR) } })) >= 400) throw new ChatError(9, 'Application request limit reached', '400 containers in 24 hours', 429);
  if (type === 'CAROUSEL') {
    const kids = [].concat(typeof b.children === 'string' ? b.children.split(',') : b.children || []).map(String);
    if (kids.length < 2 || kids.length > 10 || (await Container.countDocuments({ _id: { $in: kids }, profileId: req.me, item: true })) !== new Set(kids).size) throw bad('children: 2 to 10 containers made with is_carousel_item');
    return { id: (await createNumbered(Container, { ...base, type: 'CAROUSEL', children: kids, state: 'FINISHED' }))._id };
  }
  const url = str(b.video_url) || str(b.image_url);
  if (!url) throw bad('image_url or video_url: the public address of the file');
  const video = Boolean(b.video_url);
  const item = String(b.is_carousel_item) === 'true';
  const row = await createNumbered(Container, { ...base, type: video && !item ? 'REELS' : video ? 'VIDEO' : 'IMAGE', item });
  void bring(row, url, video ? 'video' : 'image');
  return { id: row._id };
}));

async function bring(row, url, type) {
  try {
    const { data, mime } = await fetchFile(url, MAX_BYTES[type]);
    if (!String(mime).startsWith(`${type}/`) && !/octet-stream/.test(mime)) throw new Error(`The address gives ${mime || 'an unknown type'}, not ${type === 'image' ? 'an image' : 'a video'}`);
    const key = `social/raw/${row.profileId}/${crypto.randomBytes(16).toString('hex')}`;
    await s3.send(new PutObjectCommand({ Bucket: env.aws.bucket, Key: key, Body: data, ContentType: 'application/octet-stream' }));
    await Container.updateOne({ _id: row._id }, { $set: { raw: { key, type }, state: 'FINISHED' } });
  } catch (err) {
    await Container.updateOne({ _id: row._id }, { $set: { state: 'ERROR', error: err.$metadata || err.name?.startsWith('Mongo') ? 'The file could not be saved. Try again' : err.message.slice(0, 200) } }).catch(() => {});
  }
}

router.post('/:id/media_publish', person, h(async (req) => {
  need(req, 'content_publish');
  if (!isMe(req)) throw gone();
  // Taking it first, so a call that is sent twice posts once.
  const c = await Container.findOneAndUpdate({ _id: String(both(req).creation_id), profileId: req.me, state: 'FINISHED', item: false }, { $set: { state: 'PUBLISHED' } }).lean();
  if (!c) throw new ChatError(9007, 'Media is not ready', 'Ask for status_code of the container, and publish when it is FINISHED');
  try {
    const kids = c.type === 'CAROUSEL' ? await Container.find({ _id: { $in: c.children } }).lean() : [c];
    const media = (c.type === 'CAROUSEL' ? c.children : [c._id]).map((id) => kids.find((k) => k._id === id)?.raw);
    if (media.some((m) => !m?.key)) throw new ChatError(9007, 'Media is not ready', 'A part of this album is not FINISHED');
    const { id } = await req.app_('POST', '/posts', { media, kind: c.type === 'REELS' ? 'reel' : 'post', caption: c.caption, audience: c.audience });
    await Container.updateOne({ _id: c._id }, { $set: { postId: id } });
    return { id };
  } catch (err) {
    await Container.updateOne({ _id: c._id }, { $set: { state: 'FINISHED' } });
    throw err;
  }
}));

router.get('/:id/content_publishing_limit', person, h(async (req) => {
  if (!isMe(req)) throw gone();
  return { data: [{ quota_usage: await Post.countDocuments({ authorId: req.me, createdAt: { $gt: new Date(Date.now() - 24 * HOUR) } }), config: { quota_total: 50, quota_duration: 86_400 } }] };
}));

router.get('/:id/insights', person, h(async (req) => {
  need(req, 'insights');
  let all;
  if (isMe(req)) {
    const { profile } = await req.app_('GET', '/me');
    const [sum] = await Post.aggregate([{ $match: { authorId: req.me } }, { $group: { _id: null, likes: { $sum: '$likes' }, comments: { $sum: '$comments' } } }]);
    all = { follower_count: profile.followers, media_count: profile.posts, likes: sum?.likes || 0, comments: sum?.comments || 0 };
  } else {
    const p = await ownPost(req, req.params.id);
    all = { likes: p.likes, comments: p.comments, saved: await Save.countDocuments({ postId: p._id }) };
    all.total_interactions = all.likes + all.comments + all.saved;
  }
  const want = str(req.query.metric) ? str(req.query.metric).split(',').map((s) => s.trim()) : Object.keys(all);
  const unknown = want.filter((m) => all[m] === undefined);
  if (unknown.length) throw bad(`metric: ${unknown.join(', ')} is not available here. Use ${Object.keys(all).join(', ')}`);
  return { data: want.map((name) => ({ name, period: 'lifetime', values: [{ value: all[name] }], id: `${req.params.id}/insights/${name}` })) };
}));

router.get('/:id/:list(comments|replies)', person, h(async (req) => {
  need(req, 'manage_comments');
  const parent = req.params.list === 'replies' ? await commentOf(req) : null;
  if (req.params.list === 'replies' && !parent) throw gone();
  const post = parent ? parent.p._id : (await ownPost(req, req.params.id))._id;
  const q = new URLSearchParams({ ...(parent ? { parent: req.params.id } : {}), ...(/^\d{20}$/.test(req.query.after) ? { after: req.query.after } : {}) });
  const r = await req.app_('GET', `/posts/${post}/comments?${q}`);
  return { data: r.comments.map((c) => fields(req, commentAll(c), COMMENT)), paging: r.next ? { cursors: { after: r.next } } : {} };
}));
router.post('/:id/:list(comments|replies)', person, h(async (req) => {
  need(req, 'manage_comments');
  const text = str(both(req).message) || str(both(req).text);
  if (!text) throw bad('message: what to write');
  const parent = req.params.list === 'replies' ? await commentOf(req) : null;
  if (req.params.list === 'replies' && !parent) throw gone();
  const post = parent ? parent.p._id : (await ownPost(req, req.params.id))._id;
  return { id: (await req.app_('POST', `/posts/${post}/comments`, { text, ...(parent ? { replyTo: req.params.id } : {}) })).comment.id };
}));

router.get('/:id', person, h(async (req) => {
  need(req, 'basic');
  const { id } = req.params;
  if (isMe(req)) {
    const { profile: p } = await req.app_('GET', '/me');
    const own = await SocialProfile.findById(req.me).lean();
    return fields(req, { id: req.me, user_id: req.me, username: own.username, name: own.name, biography: own.bio, profile_picture_url: await mediaLink(own.avatarKey), followers_count: p.followers, follows_count: p.following, media_count: p.posts, is_private: own.isPrivate }, ['username', 'name']);
  }
  const box = /^\d{15}$/.test(id) && (await Container.findOne({ _id: id, profileId: req.me }).lean());
  if (box) return { id, status_code: box.state, status: box.error ? `Error: ${box.error}` : box.state, ...(box.postId ? { media_id: box.postId } : {}) };
  if (!/^\d{20}$/.test(id)) throw gone();
  const c = await commentOf(req);
  if (c) {
    need(req, 'manage_comments');
    const by = await SocialProfile.findById(c.c.authorId).lean();
    return fields(req, commentAll({ ...c.c, id, author: by && { id: by._id, username: by.username } }), COMMENT);
  }
  await ownPost(req, id);
  return fields(req, postAll((await req.app_('GET', `/posts/${id}`)).post), ['caption', 'media_type', 'media_url', 'timestamp']);
}));
router.delete('/:id', person, h(async (req) => {
  const c = await commentOf(req);
  if (c) {
    need(req, 'manage_comments');
    await req.app_('DELETE', `/comments/${req.params.id}`);
  } else {
    need(req, 'content_publish');
    await ownPost(req, req.params.id);
    await req.app_('DELETE', `/posts/${req.params.id}`);
  }
  return { success: true };
}));

export default router;
