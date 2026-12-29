import mongoose from 'mongoose';

/**
 * Social data. People are known here only by `sid`, a random id. It must never be sent next to
 * the chat account id, because /api/users answers that one with a phone number.
 * Every list is read through an index with a cursor, so it can be sharded by its first field.
 */
const { Schema } = mongoose;
const model = (name, fields, indexes = []) => {
  const schema = new Schema({ _id: String, ...fields }, { timestamps: { createdAt: true, updatedAt: false } });
  for (const [keys, opts] of indexes) schema.index(keys, opts);
  return mongoose.model(name, schema);
};
const ref = { type: String, required: true };
const count = { type: Number, default: 0 };

export const SocialProfile = model(
  'SocialProfile',
  {
    userId: { ...ref, unique: true },
    username: { ...ref, unique: true },
    name: { type: String, default: '' },
    bio: { type: String, default: '' },
    avatarKey: String,
    isPrivate: { type: Boolean, required: true },
    /** Contacts who saved this person's number may be shown this profile. */
    suggest: { type: Boolean, default: true },
    suspended: { type: Boolean, default: false },
    followers: count,
    following: count,
    posts: count,
  },
  [[{ name: 1 }]],
);

/** `_id` is `follower:followee`, so following twice is impossible. */
export const Follow = model(
  'SocialFollow',
  { follower: ref, followee: ref, status: { type: String, enum: ['active', 'pending'], required: true } },
  [[{ follower: 1, status: 1, createdAt: -1 }], [{ followee: 1, status: 1, createdAt: -1 }]],
);

/** `_id` is `by:target`. */
export const Block = model('SocialBlock', { by: ref, target: ref }, [[{ by: 1 }], [{ target: 1 }]]);
/** `_id` is `owner:member`. */
export const CloseFriend = model('SocialCloseFriend', { owner: ref, member: ref }, [[{ owner: 1 }]]);

export const Post = model(
  'SocialPost',
  {
    authorId: ref,
    kind: { type: String, enum: ['post', 'reel'], default: 'post' },
    caption: { type: String, default: '' },
    tags: { type: [String], default: undefined },
    audience: { type: String, enum: ['everyone', 'followers', 'close', 'selected', 'me'], required: true },
    allowed: { type: [String], default: undefined },
    media: [{ _id: false, type: { type: String }, key: String, thumb: String, w: Number, h: Number, ms: Number }],
    /** Uploaded originals, removed once they are cleaned. */
    raw: { type: [Schema.Types.Mixed], default: undefined },
    commentsOff: { type: Boolean, default: false },
    likes: count,
    comments: count,
    state: { type: String, enum: ['processing', 'live', 'failed', 'removed'], default: 'processing' },
  },
  [
    [{ authorId: 1, state: 1, _id: -1 }],
    [{ audience: 1, state: 1, kind: 1, _id: -1 }],
    [{ tags: 1, _id: -1 }, { sparse: true }],
  ],
);

export const Like = model('SocialLike', { postId: ref, by: ref }, [[{ postId: 1, createdAt: -1 }]]);
export const Save = model('SocialSave', { postId: ref, by: ref }, [[{ by: 1, createdAt: -1 }], [{ postId: 1 }]]);
export const Comment = model(
  'SocialComment',
  { postId: ref, authorId: ref, parentId: { type: String, default: null }, text: ref, likes: count, replies: count },
  [[{ postId: 1, parentId: 1, _id: 1 }], [{ authorId: 1, createdAt: -1 }]],
);
export const CommentLike = model('SocialCommentLike', { commentId: ref, by: ref }, [[{ commentId: 1 }]]);

export const Activity = model(
  'SocialActivity',
  { to: ref, by: ref, type: ref, postId: String, commentId: String, text: String, read: { type: Boolean, default: false } },
  [[{ to: 1, _id: -1 }], [{ to: 1, read: 1 }], [{ postId: 1 }], [{ createdAt: 1 }, { expireAfterSeconds: 90 * 86_400 }]],
);

export const Report = model(
  'SocialReport',
  { by: ref, kind: ref, targetId: ref, reason: ref, state: { type: String, default: 'open' } },
  [[{ state: 1, createdAt: 1 }]],
);
