import { Activity, Block, Comment, CommentLike, Follow, Like, Post, Save, SocialProfile } from '../../models/Social.js';
import { env } from '../../config/env.js';
import { getSnowflake } from '../ids/snowflake.js';
import { emitToUsers } from '../realtime.js';
import { hidesPeer } from '../hidden.js';
import { notifySocialPush } from '../push/fcm.js';
import { cleanMedia, dropMedia, sweepUploads } from './media.js';

/** Padded, so ids always sort by time as text. */
export const newId = () => getSnowflake(env).nextId().padStart(20, '0');

export const isDuplicate = (err) => err?.code === 11000;

const LINES = {
  like: 'liked your post',
  comment: 'commented on your post',
  reply: 'replied to your comment',
  comment_like: 'liked your comment',
  follow: 'started following you',
  request: 'asked to follow you',
  accepted: 'accepted your follow request',
};

/** Tells someone about an action, once, unless they have blocked or hidden the person. */
export async function tell({ to, from, type, postId, commentId, text }) {
  if (to === from._id) return;
  const [target, blocked] = await Promise.all([
    SocialProfile.findById(to).lean(),
    Block.exists({ _id: { $in: [`${to}:${from._id}`, `${from._id}:${to}`] } }),
  ]);
  if (!target || blocked || hidesPeer(target.userId, from.userId)) return;
  if (['like', 'comment_like', 'follow', 'request', 'accepted'].includes(type)) {
    if (await Activity.exists({ to, by: from._id, type, ...(postId ? { postId } : {}), ...(commentId ? { commentId } : {}) })) return;
  }
  await Activity.create({ _id: newId(), to, by: from._id, type, postId, commentId, text: text?.slice(0, 120) });
  emitToUsers([target.userId], { t: 'social.activity' });
  void import('../platform/socialEvents.js').then((m) => m.socialEvent({ to, from, type, postId, commentId, text })).catch((err) => console.error('[platform] social event', err.message));
  await notifySocialPush(target.userId, { title: `@${from.username}`, body: LINES[type] });
}

export const tellQuietly = (event) => tell(event).catch((err) => console.error('[social] notify failed', err.message));

// ---------------------------------------------------------------- media queue

const queue = [];
let working = false;

/** One at a time, so rebuilding a video never slows down chats and calls. */
export function prepare(postId) {
  if (!queue.includes(postId)) queue.push(postId);
  if (!working) void work();
}

async function work() {
  working = true;
  for (let id = queue.shift(); id; id = queue.shift()) {
    const post = await Post.findById(id).lean().catch(() => null);
    if (post?.state !== 'processing') continue;
    const made = [];
    let state = 'live';
    try {
      for (const raw of post.raw || []) made.push(await cleanMedia(raw, post.authorId));
    } catch (err) {
      console.error('[social] media failed', id, err.message);
      state = 'failed';
    }
    const keys = made.flatMap((m) => [m.key, m.thumb]);
    const done = await Post.updateOne(
      { _id: id, state: 'processing' },
      { $set: { state, media: state === 'live' ? made : [] }, $unset: { raw: 1 } },
    ).catch(() => null);
    if (!done) continue; // Database is away: the uploads stay, and a restart tries again.
    if (state === 'failed' || !done.modifiedCount) await dropMedia(keys);
    else await SocialProfile.updateOne({ _id: post.authorId }, { $inc: { posts: 1 } });
    await dropMedia((post.raw || []).map((r) => r.key));
    const author = await SocialProfile.findById(post.authorId).select('userId').lean();
    if (author) emitToUsers([author.userId], { t: 'social.post', postId: id, state });
  }
  working = false;
}

export async function resumeWork() {
  const sweep = () => sweepUploads().catch((err) => console.error('[social] sweep failed', err.message));
  setInterval(sweep, 86_400_000).unref();
  void sweep();
  for (const p of await Post.find({ state: 'processing' }).select('_id').lean()) prepare(p._id);
}

export async function removePost(post) {
  await Post.deleteOne({ _id: post._id });
  if (post.state === 'live') await SocialProfile.updateOne({ _id: post.authorId }, { $inc: { posts: -1 } });
  await dropMedia([...(post.media || []).flatMap((m) => [m.key, m.thumb]), ...(post.raw || []).map((r) => r.key)]);
  const comments = await Comment.find({ postId: post._id }).select('_id').lean();
  await Promise.all([
    CommentLike.deleteMany({ commentId: { $in: comments.map((c) => c._id) } }),
    Comment.deleteMany({ postId: post._id }),
    Like.deleteMany({ postId: post._id }),
    Save.deleteMany({ postId: post._id }),
    Activity.deleteMany({ postId: post._id }),
  ]);
}

// ---------------------------------------------------------------- follows

/** Counts change only when a row really changed, so tapping fast cannot skew them. */
export async function unfollow(follower, followee) {
  const row = await Follow.findOneAndDelete({ _id: `${follower}:${followee}` }).lean();
  if (row?.status === 'active') await shift(follower, followee, -1);
  await Activity.deleteMany({ to: followee, by: follower, type: { $in: ['follow', 'request'] } });
}

export const shift = (follower, followee, by) =>
  Promise.all([
    SocialProfile.updateOne({ _id: follower }, { $inc: { following: by } }),
    SocialProfile.updateOne({ _id: followee }, { $inc: { followers: by } }),
  ]);

export async function accept(follower, followee) {
  const row = await Follow.updateOne({ _id: `${follower}:${followee}`, status: 'pending' }, { $set: { status: 'active' } });
  if (row.modifiedCount) await shift(follower, followee, 1);
  return Boolean(row.modifiedCount);
}
