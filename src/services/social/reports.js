import { Activity, Comment, CommentLike, Post, Report, SocialProfile } from '../../models/Social.js';
import { mediaLink } from './media.js';
import { removePost } from './posts.js';

/** Reports from Social, for reviewers in the app and on the super admin site. */
export async function listReports() {
  const rows = await Report.find({ state: 'open' }).sort({ createdAt: 1 }).limit(50).lean();
  return Promise.all(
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
}

export async function settleReport(id, remove) {
  const r = await Report.findById(id).lean();
  if (!r) return false;
  if (remove) {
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
  await Report.updateMany({ kind: r.kind, targetId: r.targetId }, { $set: { state: remove ? 'removed' : 'kept' } });
  return true;
}

export async function removeComment(c) {
  const gone = await Comment.find({ $or: [{ _id: c._id }, { postId: c.postId, parentId: c._id }] }).select('_id').lean();
  const ids = gone.map((g) => g._id);
  const { deletedCount } = await Comment.deleteMany({ _id: { $in: ids } });
  if (!deletedCount) return;
  await Post.updateOne({ _id: c.postId }, { $inc: { comments: -deletedCount } });
  if (c.parentId) await Comment.updateOne({ _id: c.parentId }, { $inc: { replies: -1 } });
  await Promise.all([CommentLike.deleteMany({ commentId: { $in: ids } }), Activity.deleteMany({ postId: c.postId, commentId: { $in: ids } })]);
}
