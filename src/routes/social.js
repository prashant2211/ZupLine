import crypto from 'crypto';
import { Router } from 'express';
import { User } from '../models/User.js';
import {
  Activity, Block, CloseFriend, Comment, CommentLike, Follow, Like, Post, Report, Save, SocialProfile,
} from '../models/Social.js';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';
import { socialRateLimit } from '../middleware/rateLimit.js';
import { hiddenPeerIds } from '../services/hidden.js';
import { Viewer } from '../services/social/access.js';
import { cleanAvatar, dropMedia, MAX_BYTES, mediaLink, ownsUpload, uploadLink } from '../services/social/media.js';
import { accept, isDuplicate, newId, prepare, removePost, shift, tellQuietly, unfollow } from '../services/social/posts.js';

const PAGE = 20;
const DAY = 86_400_000;
const AUDIENCES = ['everyone', 'followers', 'close', 'selected', 'me'];
const REASONS = ['spam', 'nudity', 'violence', 'hate', 'bullying', 'child_safety', 'self_harm', 'fake', 'other'];

class Bad extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const missing = () => new Bad(404, 'This is not available');
const handle = (fn) => (req, res, next) =>
  fn(req, res)
    .then((out) => res.headersSent || res.json(out ?? { ok: true }))
    .catch(next);
/** Request values used in queries are always plain text, never objects. */
const str = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : '');
const clean = (v, max) => str(v, max * 4).replace(/[\u0000-\u0009\u000B-\u001F\u202A-\u202E\u2066-\u2069]/g, '').trim().slice(0, max);
const cursor = (req) => (/^\d{20}$/.test(req.query.before) ? { _id: { $lt: req.query.before } } : {});
const since = (ms) => new Date(Date.now() - ms);

async function limit(Model, filter, max, ms, message) {
  if ((await Model.countDocuments({ ...filter, createdAt: { $gt: since(ms) } }).limit(max)) >= max) throw new Bad(429, message);
}

const router = Router();
router.use(requireAuth, socialRateLimit);
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---------------------------------------------------------------- my profile

const USERNAME = /^(?=.{3,24}$)[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/;
const RESERVED = new Set(['admin', 'zupline', 'support', 'help', 'official', 'security', 'moderator', 'system', 'about', 'api']);

/** Only phone numbers named in the server's own settings may review reports. */
const isReviewer = ({ user }) => {
  const full = user.phone.startsWith('+') ? user.phone : `${user.countryCode}${user.phone}`;
  return env.socialReviewers.includes(full.replace(/\D/g, ''));
};

const mine = (req) => SocialProfile.findOne({ userId: String(req.user._id) }).lean();

async function myProfile(p) {
  const viewer = new Viewer(p);
  const [unread, requests] = await Promise.all([
    Activity.countDocuments({ to: p._id, read: false }).limit(100),
    Follow.countDocuments({ followee: p._id, status: 'pending', follower: { $nin: await hiddenSids(viewer) } }).limit(100),
  ]);
  return { ...(await viewer.person(p._id)), bio: p.bio, suggest: p.suggest, posts: p.posts, ...(await followCounts(viewer, p)), unread, requests };
}

/** Hidden people are missing from my lists, so they are missing from the numbers too. */
async function followCounts(viewer, p) {
  if (viewer.sid !== p._id) return { followers: Math.max(0, p.followers), following: Math.max(0, p.following) };
  const hidden = await hiddenSids(viewer);
  if (!hidden.length) return { followers: Math.max(0, p.followers), following: Math.max(0, p.following) };
  const [a, b] = await Promise.all([
    Follow.countDocuments({ _id: { $in: hidden.map((h) => `${h}:${p._id}`) }, status: 'active' }),
    Follow.countDocuments({ _id: { $in: hidden.map((h) => `${p._id}:${h}`) }, status: 'active' }),
  ]);
  return { followers: Math.max(0, p.followers - a), following: Math.max(0, p.following - b) };
}

async function hiddenSids(viewer) {
  const ids = hiddenPeerIds(viewer.userId);
  return ids.length ? (await SocialProfile.find({ userId: { $in: ids } }).select('_id').lean()).map((p) => p._id) : [];
}

router.get('/me', handle(async (req) => {
  const p = await mine(req);
  return { profile: p ? await myProfile(p) : null, reviewer: isReviewer(req) };
}));

router.get('/username', handle(async (req) => {
  const username = str(req.query.u).toLowerCase();
  if (!USERNAME.test(username) || RESERVED.has(username)) return { ok: false, reason: 'Use 3 to 24 letters, numbers, dots or _' };
  const taken = await SocialProfile.findOne({ username }).select('userId').lean();
  return taken && taken.userId !== String(req.user._id) ? { ok: false, reason: 'This username is taken' } : { ok: true };
}));

router.post('/profile', handle(async (req) => {
  const b = req.body || {};
  const old = await mine(req);
  const set = {};
  if (b.username !== undefined || !old) {
    set.username = str(b.username).toLowerCase();
    if (!USERNAME.test(set.username) || RESERVED.has(set.username)) throw new Bad(400, 'Use 3 to 24 letters, numbers, dots or _');
  }
  if (b.name !== undefined) set.name = clean(b.name, 40);
  if (b.bio !== undefined) set.bio = clean(b.bio, 160);
  if (typeof b.isPrivate === 'boolean') set.isPrivate = b.isPrivate;
  else if (!old) throw new Bad(400, 'Choose a private or a public account');
  if (typeof b.suggest === 'boolean') set.suggest = b.suggest;
  const sid = old?._id || crypto.randomBytes(12).toString('hex');
  if (b.avatar && old) {
    if (!ownsUpload(b.avatar, sid)) throw new Bad(400, 'Upload the photo again');
    try {
      set.avatarKey = await cleanAvatar(b.avatar, sid);
    } catch {
      throw new Bad(400, 'That photo could not be used');
    } finally {
      void dropMedia([b.avatar]);
    }
  }
  try {
    if (old) await SocialProfile.updateOne({ _id: sid }, { $set: set });
    else await SocialProfile.create({ _id: sid, userId: String(req.user._id), ...set });
  } catch (err) {
    if (isDuplicate(err)) throw new Bad(409, 'This username is taken');
    throw err;
  }
  if (set.avatarKey && old?.avatarKey) void dropMedia([old.avatarKey]);
  // Opening a private account lets everyone in who was waiting.
  if (old?.isPrivate && set.isPrivate === false) {
    for (const f of await Follow.find({ followee: sid, status: 'pending' }).limit(1000).lean()) await accept(f.follower, sid);
  }
  return { profile: await myProfile(await mine(req)) };
}));

// Everything below needs a Social profile.
router.use((req, _res, next) => {
  mine(req)
    .then((p) => {
      if (!p) throw new Bad(428, 'Set up your Social profile first');
      if (p.suspended) throw new Bad(403, 'Your Social account was closed for breaking the rules');
      req.me = p;
      req.viewer = new Viewer(p);
      next();
    })
    .catch(next);
});

// ---------------------------------------------------------------- people

async function people(viewer, sids) {
  await viewer.know(sids);
  return (await Promise.all(sids.filter((id) => viewer.lists(id)).map((id) => viewer.person(id)))).filter(Boolean);
}

async function meet(req, sid = str(req.params.id)) {
  await req.viewer.know([sid]);
  if (!req.viewer.meets(sid)) throw missing();
  return req.viewer.get(sid);
}

router.get('/search', handle(async (req) => {
  const q = str(req.query.q, 40).trim().toLowerCase().replace(/^@/, '');
  if (q.startsWith('#')) {
    const rows = await Post.find({ tags: q.slice(1), audience: 'everyone', state: 'live' }).sort({ _id: -1 }).limit(60).lean();
    return { people: [], posts: (await req.viewer.posts(rows)).filter((p) => req.viewer.lists(p.author.id)) };
  }
  if (q.length < 2) return { people: [], posts: [] };
  const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const found = await SocialProfile.find({ username: { $regex: `^${safe}` } }).limit(30).select('_id').lean();
  const named = found.length < 20 ? await SocialProfile.find({ name: { $regex: `^${safe}`, $options: 'i' } }).limit(20).select('_id').lean() : [];
  const ids = [...new Set([...found, ...named].map((p) => p._id))].filter((id) => id !== req.me._id);
  return { people: await people(req.viewer, ids), posts: [] };
}));

router.get('/suggestions', handle(async (req) => {
  const [me, following] = await Promise.all([
    User.findById(req.user._id).select('contactIds').lean(),
    Follow.find({ follower: req.me._id }).sort({ createdAt: -1 }).limit(500).select('followee').lean(),
  ]);
  const skip = new Set([req.me._id, ...following.map((f) => f.followee)]);
  const contacts = await SocialProfile.find({ userId: { $in: (me?.contactIds || []).slice(0, 5000) }, suggest: true }).select('_id').limit(60).lean();
  const near = following.length
    ? await Follow.aggregate([
        { $match: { follower: { $in: following.slice(0, 100).map((f) => f.followee) }, status: 'active' } },
        { $limit: 5000 },
        { $group: { _id: '$followee', n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $limit: 40 },
      ])
    : [];
  const ids = [...new Set([...contacts, ...near].map((p) => p._id))].filter((id) => !skip.has(id)).slice(0, 40);
  return { people: await people(req.viewer, ids) };
}));

router.get('/u/:id', handle(async (req) => {
  const { profile } = await meet(req);
  if (profile._id === req.me._id) return { profile: await myProfile(req.me) };
  return {
    profile: {
      ...(await req.viewer.person(profile._id)),
      bio: profile.bio,
      posts: Math.max(0, profile.posts),
      ...(await followCounts(req.viewer, profile)),
      canSee: req.viewer.canSeePosts(profile._id),
    },
  };
}));

router.get('/u/:id/posts', handle(async (req) => {
  await meet(req);
  const kind = req.query.kind === 'reel' ? { kind: 'reel' } : {};
  const own = req.params.id === req.me._id;
  const rows = await Post.find({ authorId: str(req.params.id), state: own ? { $ne: 'removed' } : 'live', ...kind, ...cursor(req) }).sort({ _id: -1 }).limit(30).lean();
  return page(req, rows, 30);
}));

const page = async (req, rows, size) => ({ posts: await req.viewer.posts(rows), next: rows.length === size ? rows.at(-1)._id : null });

router.get('/u/:id/:list(followers|following)', handle(async (req) => {
  const sid = str(req.params.id);
  await meet(req);
  if (!req.viewer.canSeePosts(sid)) throw new Bad(403, 'This account is private');
  const [mineIs, other] = req.params.list === 'followers' ? ['followee', 'follower'] : ['follower', 'followee'];
  const at = new Date(Number(req.query.at) || Date.now() + 1000);
  const rows = await Follow.find({ [mineIs]: sid, status: 'active', createdAt: { $lt: at } }).sort({ createdAt: -1 }).limit(50).lean();
  return { people: await people(req.viewer, rows.map((r) => r[other])), next: rows.length === 50 ? rows.at(-1).createdAt.getTime() : null };
}));

router.post('/u/:id/follow', handle(async (req) => {
  const { profile } = await meet(req);
  const me = req.me._id;
  if (profile._id === me) throw new Bad(400, 'That is you');
  await limit(Follow, { follower: me }, 200, DAY, 'You followed many people today. Try again tomorrow');
  const status = profile.isPrivate ? 'pending' : 'active';
  try {
    await Follow.create({ _id: `${me}:${profile._id}`, follower: me, followee: profile._id, status });
  } catch (err) {
    if (!isDuplicate(err)) throw err;
    return { follow: (await Follow.findById(`${me}:${profile._id}`).lean())?.status || 'none' };
  }
  if (status === 'active') await shift(me, profile._id, 1);
  void tellQuietly({ to: profile._id, from: req.me, type: status === 'active' ? 'follow' : 'request' });
  return { follow: status };
}));

router.delete('/u/:id/follow', handle(async (req) => {
  await unfollow(req.me._id, str(req.params.id));
  return { follow: 'none' };
}));

router.delete('/u/:id/follower', handle((req) => unfollow(str(req.params.id), req.me._id)));

router.get('/requests', handle(async (req) => {
  const rows = await Follow.find({ followee: req.me._id, status: 'pending' }).sort({ createdAt: -1 }).limit(100).lean();
  return { people: await people(req.viewer, rows.map((r) => r.follower)) };
}));

router.post('/requests/:id', handle(async (req) => {
  const from = str(req.params.id);
  if (req.body?.accept !== true) {
    await Follow.deleteOne({ _id: `${from}:${req.me._id}`, status: 'pending' });
  } else if (await accept(from, req.me._id)) {
    void tellQuietly({ to: from, from: req.me, type: 'accepted' });
  }
  await Activity.deleteMany({ to: req.me._id, by: from, type: 'request' });
}));

router.post('/u/:id/block', handle(async (req) => {
  const [me, them] = [req.me._id, str(req.params.id)];
  if (me === them || !(await SocialProfile.exists({ _id: them }))) throw missing();
  await Block.updateOne({ _id: `${me}:${them}` }, { $setOnInsert: { by: me, target: them } }, { upsert: true });
  await Promise.all([unfollow(me, them), unfollow(them, me)]);
  await CloseFriend.deleteMany({ _id: { $in: [`${me}:${them}`, `${them}:${me}`] } });
  await Activity.deleteMany({ $or: [{ to: me, by: them }, { to: them, by: me }] });
}));

router.delete('/u/:id/block', handle((req) => Block.deleteOne({ _id: `${req.me._id}:${str(req.params.id)}` }).then(() => null)));

router.get('/blocks', handle(async (req) => {
  const ids = (await Block.find({ by: req.me._id }).limit(500).lean()).map((b) => b.target);
  await req.viewer.know(ids);
  return { people: (await Promise.all(ids.map((id) => req.viewer.person(id)))).filter(Boolean) };
}));

router.get('/close', handle(async (req) => {
  const ids = (await CloseFriend.find({ owner: req.me._id }).limit(500).lean()).map((c) => c.member);
  return { people: await people(req.viewer, ids) };
}));

router.post('/close/:id', handle(async (req) => {
  const _id = `${req.me._id}:${str(req.params.id)}`;
  if (req.body?.on !== true) return void (await CloseFriend.deleteOne({ _id }));
  const { profile } = await meet(req);
  if ((await CloseFriend.countDocuments({ owner: req.me._id })) >= 500) throw new Bad(400, 'You can have up to 500 close friends');
  await CloseFriend.updateOne({ _id }, { $setOnInsert: { owner: req.me._id, member: profile._id } }, { upsert: true });
}));

// ---------------------------------------------------------------- posts

router.post('/uploads', handle(async (req) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length || items.length > 10) throw new Bad(400, 'Choose 1 to 10 photos or videos');
  for (const i of items) {
    if (!Object.hasOwn(MAX_BYTES, i?.type) || !Number.isInteger(i.size) || i.size < 1) throw new Bad(400, 'This file cannot be posted');
    if (i.size > MAX_BYTES[i.type]) throw new Bad(413, `${i.type === 'video' ? 'Videos' : 'Photos'} can be up to ${MAX_BYTES[i.type] / 1048576} MB`);
  }
  return { uploads: await Promise.all(items.map((i) => uploadLink(req.me._id, i.type, i.size))) };
}));

async function audience(req, b) {
  if (!AUDIENCES.includes(b.audience)) throw new Bad(400, 'Choose who can see this');
  if (b.audience !== 'selected') return { audience: b.audience, allowed: undefined };
  const ids = [...new Set((Array.isArray(b.allowed) ? b.allowed : []).filter((x) => typeof x === 'string'))].slice(0, 200);
  await req.viewer.know(ids);
  const allowed = ids.filter((id) => id !== req.me._id && req.viewer.meets(id));
  if (!allowed.length) throw new Bad(400, 'Choose at least one person');
  return { audience: 'selected', allowed };
}

const tagsOf = (caption) => {
  const tags = [...new Set([...caption.matchAll(/#([\p{L}\p{N}_]{1,40})/gu)].map((m) => m[1].toLowerCase()))].slice(0, 20);
  return tags.length ? tags : undefined;
};

router.post('/posts', handle(async (req) => {
  const b = req.body || {};
  const items = Array.isArray(b.media) ? b.media : [];
  const kind = b.kind === 'reel' ? 'reel' : 'post';
  if (!items.length || items.length > 10) throw new Bad(400, 'Choose 1 to 10 photos or videos');
  if (kind === 'reel' && (items.length !== 1 || items[0].type !== 'video')) throw new Bad(400, 'A reel is one video');
  const raw = items.map((m) => {
    if (!ownsUpload(m?.key, req.me._id) || !Object.hasOwn(MAX_BYTES, m.type)) throw new Bad(400, 'Upload the files again');
    const n = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
    return { key: m.key, type: m.type, startMs: n(m.startMs), endMs: n(m.endMs), coverMs: n(m.coverMs), mute: m.mute === true };
  });
  if (new Set(raw.map((r) => r.key)).size !== raw.length) throw new Bad(400, 'Upload the files again');
  if (await Post.exists({ authorId: req.me._id, 'raw.key': { $in: raw.map((r) => r.key) } })) throw new Bad(409, 'This is already being posted');
  await limit(Post, { authorId: req.me._id }, 50, DAY, 'You posted a lot today. Try again tomorrow');
  const caption = clean(b.caption, 2200);
  const _id = newId();
  await Post.create({ _id, authorId: req.me._id, kind, caption, tags: tagsOf(caption), ...(await audience(req, b)), raw, commentsOff: b.commentsOff === true });
  prepare(_id);
  return { id: _id, state: 'processing' };
}));

async function onePost(req, id = str(req.params.id)) {
  const post = await Post.findById(id).lean();
  if (!post) throw missing();
  await req.viewer.know([post.authorId]);
  if (!req.viewer.canSee(post)) throw missing();
  return post;
}
const ownPost = async (req) => {
  const post = await Post.findOne({ _id: str(req.params.id), authorId: req.me._id }).lean();
  if (!post) throw missing();
  return post;
};

router.get('/posts/:id', handle(async (req) => ({ post: (await req.viewer.posts([await onePost(req)]))[0] })));

router.patch('/posts/:id', handle(async (req) => {
  const post = await ownPost(req);
  const b = req.body || {};
  const set = {};
  if (b.caption !== undefined) Object.assign(set, { caption: clean(b.caption, 2200), tags: tagsOf(clean(b.caption, 2200)) });
  if (b.audience !== undefined) Object.assign(set, await audience(req, b));
  if (typeof b.commentsOff === 'boolean') set.commentsOff = b.commentsOff;
  const unset = Object.fromEntries(Object.keys(set).filter((k) => set[k] === undefined).map((k) => [k, 1]));
  for (const k of Object.keys(unset)) delete set[k];
  await Post.updateOne({ _id: post._id }, { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) });
  return { post: (await req.viewer.posts([await Post.findById(post._id).lean()]))[0] };
}));

router.delete('/posts/:id', handle(async (req) => removePost(await ownPost(req))));

router.get('/feed', handle(async (req) => {
  const rows = await Follow.find({ follower: req.me._id, status: 'active' }).sort({ createdAt: -1 }).limit(5000).select('followee').lean();
  const posts = await Post.find({ authorId: { $in: [req.me._id, ...rows.map((r) => r.followee)] }, state: 'live', ...cursor(req) }).sort({ _id: -1 }).limit(PAGE).lean();
  const out = await page(req, posts, PAGE);
  return { ...out, posts: out.posts.filter((p) => req.viewer.lists(p.author.id)) };
}));

/** Public posts from people the viewer does not follow yet. */
router.get('/explore', handle(async (req) => {
  const kind = ['post', 'reel'].includes(req.query.kind) ? { kind: req.query.kind } : {};
  const size = kind.kind === 'reel' ? 12 : 30;
  const rows = await Post.find({ audience: 'everyone', state: 'live', ...kind, ...cursor(req) }).sort({ _id: -1 }).limit(size).lean();
  const out = await page(req, rows, size);
  return { ...out, posts: out.posts.filter((p) => req.viewer.lists(p.author.id)) };
}));

/** Adds or removes one row and moves the counter only when that row changed. */
async function toggle({ on, Model, row, Target, id, field }) {
  if (on) {
    try {
      await Model.create(row);
    } catch (err) {
      if (isDuplicate(err)) return false;
      throw err;
    }
    if (field) await Target.updateOne({ _id: id }, { $inc: { [field]: 1 } });
    return true;
  }
  const gone = await Model.deleteOne({ _id: row._id });
  if (field && gone.deletedCount) await Target.updateOne({ _id: id }, { $inc: { [field]: -1 } });
  return false;
}

router.post('/posts/:id/like', handle(async (req) => {
  const post = await onePost(req);
  const row = { _id: `${post._id}:${req.me._id}`, postId: post._id, by: req.me._id };
  if (await toggle({ on: req.body?.on === true, Model: Like, row, Target: Post, id: post._id, field: 'likes' })) {
    void tellQuietly({ to: post.authorId, from: req.me, type: 'like', postId: post._id });
  }
}));

router.post('/posts/:id/save', handle(async (req) => {
  const on = req.body?.on === true;
  const id = on ? (await onePost(req))._id : str(req.params.id);
  await toggle({ on, Model: Save, row: { _id: `${id}:${req.me._id}`, postId: id, by: req.me._id } });
}));

router.get('/saved', handle(async (req) => {
  const at = new Date(Number(req.query.at) || Date.now() + 1000);
  const saves = await Save.find({ by: req.me._id, createdAt: { $lt: at } }).sort({ createdAt: -1 }).limit(30).lean();
  const rows = new Map((await Post.find({ _id: { $in: saves.map((s) => s.postId) } }).lean()).map((p) => [p._id, p]));
  const posts = await req.viewer.posts(saves.map((s) => rows.get(s.postId)).filter(Boolean));
  return { posts: posts.filter((p) => req.viewer.lists(p.author.id)), next: saves.length === 30 ? saves.at(-1).createdAt.getTime() : null };
}));

router.get('/posts/:id/likes', handle(async (req) => {
  const post = await onePost(req);
  const rows = await Like.find({ postId: post._id }).sort({ createdAt: -1 }).limit(100).lean();
  return { people: await people(req.viewer, rows.map((r) => r.by)) };
}));

// ---------------------------------------------------------------- comments

async function comments(req, post, rows) {
  await req.viewer.know(rows.map((c) => c.authorId));
  const seen = rows.filter((c) => req.viewer.lists(c.authorId));
  const liked = new Set((await CommentLike.find({ _id: { $in: seen.map((c) => `${c._id}:${req.me._id}`) } }).lean()).map((l) => l.commentId));
  return Promise.all(
    seen.map(async (c) => ({
      id: c._id,
      parentId: c.parentId,
      author: await req.viewer.person(c.authorId),
      text: c.text,
      createdAt: c.createdAt,
      likes: c.likes,
      replies: c.replies,
      liked: liked.has(c._id),
      canDelete: c.authorId === req.me._id || post.authorId === req.me._id,
    })),
  );
}

router.get('/posts/:id/comments', handle(async (req) => {
  const post = await onePost(req);
  if (post.commentsOff) return { comments: [], next: null };
  const after = /^\d{20}$/.test(req.query.after) ? { _id: { $gt: req.query.after } } : {};
  const rows = await Comment.find({ postId: post._id, parentId: str(req.query.parent) || null, ...after }).sort({ _id: 1 }).limit(30).lean();
  return { comments: await comments(req, post, rows), next: rows.length === 30 ? rows.at(-1)._id : null };
}));

router.post('/posts/:id/comments', handle(async (req) => {
  const post = await onePost(req);
  if (post.commentsOff) throw new Bad(403, 'Comments are off for this post');
  const text = clean(req.body?.text, 1000);
  if (!text) throw new Bad(400, 'Write a comment');
  await limit(Comment, { authorId: req.me._id }, 15, 60_000, 'You are commenting too fast. Wait a minute');
  let to = post.authorId;
  let parentId = null;
  if (req.body?.replyTo) {
    const target = await Comment.findOne({ _id: str(req.body.replyTo), postId: post._id }).lean();
    if (!target) throw missing();
    await req.viewer.know([target.authorId]);
    if (!req.viewer.meets(target.authorId)) throw missing();
    parentId = target.parentId || target._id; // One level, as in other apps.
    to = target.authorId;
  }
  const row = (await Comment.create({ _id: newId(), postId: post._id, authorId: req.me._id, parentId, text })).toObject();
  await Post.updateOne({ _id: post._id }, { $inc: { comments: 1 } });
  if (parentId) await Comment.updateOne({ _id: parentId }, { $inc: { replies: 1 } });
  void tellQuietly({ to, from: req.me, type: parentId ? 'reply' : 'comment', postId: post._id, commentId: row._id, text });
  return { comment: (await comments(req, post, [row]))[0] };
}));

router.delete('/comments/:id', handle(async (req) => {
  const c = await Comment.findById(str(req.params.id)).lean();
  const post = c && (await Post.findById(c.postId).lean());
  if (!post || (c.authorId !== req.me._id && post.authorId !== req.me._id)) throw missing();
  await removeComment(c);
}));

async function removeComment(c) {
  const gone = await Comment.find({ $or: [{ _id: c._id }, { postId: c.postId, parentId: c._id }] }).select('_id').lean();
  const ids = gone.map((g) => g._id);
  const { deletedCount } = await Comment.deleteMany({ _id: { $in: ids } });
  if (!deletedCount) return;
  await Post.updateOne({ _id: c.postId }, { $inc: { comments: -deletedCount } });
  if (c.parentId) await Comment.updateOne({ _id: c.parentId }, { $inc: { replies: -1 } });
  await Promise.all([CommentLike.deleteMany({ commentId: { $in: ids } }), Activity.deleteMany({ postId: c.postId, commentId: { $in: ids } })]);
}

router.post('/comments/:id/like', handle(async (req) => {
  const c = await Comment.findById(str(req.params.id)).lean();
  if (!c) throw missing();
  await onePost(req, c.postId);
  const row = { _id: `${c._id}:${req.me._id}`, commentId: c._id, by: req.me._id };
  if (await toggle({ on: req.body?.on === true, Model: CommentLike, row, Target: Comment, id: c._id, field: 'likes' })) {
    void tellQuietly({ to: c.authorId, from: req.me, type: 'comment_like', postId: c.postId, commentId: c._id });
  }
}));

// ---------------------------------------------------------------- activity and safety

router.get('/activity', handle(async (req) => {
  const rows = await Activity.find({ to: req.me._id, ...cursor(req) }).sort({ _id: -1 }).limit(40).lean();
  await req.viewer.know(rows.map((r) => r.by));
  const posts = new Map(
    (await req.viewer.posts(await Post.find({ _id: { $in: [...new Set(rows.map((r) => r.postId).filter(Boolean))] } }).lean())).map((p) => [p.id, p]),
  );
  const seen = rows.filter((r) => req.viewer.lists(r.by) && (!r.postId || posts.has(r.postId)));
  const items = await Promise.all(
    seen.map(async (r) => ({
      id: r._id, type: r.type, who: await req.viewer.person(r.by), postId: r.postId, text: r.text, read: r.read, createdAt: r.createdAt,
      thumb: posts.get(r.postId)?.media[0]?.thumb || null,
    })),
  );
  return { items, next: rows.length === 40 ? rows.at(-1)._id : null };
}));

router.post('/activity/read', handle((req) => Activity.updateMany({ to: req.me._id, read: false }, { $set: { read: true } }).then(() => null)));

router.post('/report', handle(async (req) => {
  const { kind, reason } = req.body || {};
  const targetId = str(req.body?.id);
  if (!REASONS.includes(reason)) throw new Bad(400, 'Choose a reason');
  if (kind === 'post') await onePost(req, targetId);
  else if (kind === 'person') await meet(req, targetId);
  else if (kind === 'comment') {
    const c = await Comment.findById(targetId).lean();
    if (!c) throw missing();
    await onePost(req, c.postId);
  } else throw new Bad(400, 'Unknown report');
  await limit(Report, { by: req.me._id }, 50, DAY, 'Too many reports today');
  await Report.updateOne({ _id: `${kind}:${targetId}:${req.me._id}` }, { $setOnInsert: { by: req.me._id, kind, targetId, reason } }, { upsert: true });
}));

router.get('/reports', handle(async (req) => {
  if (!isReviewer(req)) throw missing();
  const rows = await Report.find({ state: 'open' }).sort({ createdAt: 1 }).limit(50).lean();
  const items = await Promise.all(
    rows.map(async (r) => {
      const comment = r.kind === 'comment' ? await Comment.findById(r.targetId).lean() : null;
      const post = r.kind === 'person' ? null : await Post.findById(comment ? comment.postId : r.targetId).lean();
      const who = await SocialProfile.findById(r.kind === 'person' ? r.targetId : (comment || post)?.authorId).lean();
      return {
        id: r._id, kind: r.kind, reason: r.reason, createdAt: r.createdAt,
        username: who?.username || '', text: comment?.text ?? post?.caption ?? who?.bio ?? '',
        media: await Promise.all((r.kind === 'post' ? post?.media || [] : []).map(async (m) => ({ type: m.type, w: m.w, h: m.h, ms: m.ms, url: await mediaLink(m.key), thumb: await mediaLink(m.thumb) }))),
      };
    }),
  );
  return { items };
}));

router.post('/reports/:id', handle(async (req) => {
  if (!isReviewer(req)) throw missing();
  const r = await Report.findById(str(req.params.id, 120)).lean();
  if (!r) throw missing();
  if (req.body?.remove === true) {
    if (r.kind === 'person') await SocialProfile.updateOne({ _id: r.targetId }, { $set: { suspended: true } });
    if (r.kind === 'post') {
      const post = await Post.findById(r.targetId).lean();
      if (post) await removePost(post);
    }
    if (r.kind === 'comment') {
      const c = await Comment.findById(r.targetId).lean();
      if (c) await removeComment(c);
    }
  }
  await Report.updateMany({ kind: r.kind, targetId: r.targetId }, { $set: { state: req.body?.remove === true ? 'removed' : 'kept' } });
}));

router.use((err, _req, res, next) => (err instanceof Bad ? res.status(err.status).json({ error: err.message }) : next(err)));

export default router;
