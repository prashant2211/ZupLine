import { Block, CloseFriend, Follow, Like, Save, SocialProfile } from '../../models/Social.js';
import { hidesPeer } from '../hidden.js';
import { mediaLink } from './media.js';

/**
 * The only place that decides who may see what. Every route that returns a person, a post or a
 * comment goes through here.
 */
export class Viewer {
  constructor(profile) {
    this.sid = profile._id;
    this.userId = profile.userId;
    this.people = new Map([[profile._id, { profile, follow: 'self', close: true, blocked: false, hidden: false }]]);
  }

  /** Loads people and how the viewer stands to them, in one round of queries. */
  async know(sids) {
    const need = [...new Set(sids.map(String))].filter((id) => !this.people.has(id));
    if (!need.length) return;
    const me = this.sid;
    const pairs = need.flatMap((id) => [`${me}:${id}`, `${id}:${me}`]);
    const [profiles, follows, blocks, close] = await Promise.all([
      SocialProfile.find({ _id: { $in: need } }).lean(),
      Follow.find({ _id: { $in: pairs } }).lean(),
      Block.find({ _id: { $in: pairs } }).lean(),
      CloseFriend.find({ _id: { $in: need.map((id) => `${id}:${me}`) } }).lean(),
    ]);
    const by = (rows) => new Map(rows.map((r) => [r._id, r]));
    const [p, f, b, c] = [by(profiles), by(follows), by(blocks), by(close)];
    for (const id of need) {
      const profile = p.get(id) || null;
      // Someone the viewer has hidden must look like a stranger, or following would give them away.
      const hidden = Boolean(profile && hidesPeer(this.userId, profile.userId));
      this.people.set(id, {
        profile,
        hidden,
        follow: hidden ? 'none' : f.get(`${me}:${id}`)?.status || 'none',
        followsMe: !hidden && f.get(`${id}:${me}`)?.status === 'active',
        close: !hidden && c.has(`${id}:${me}`),
        blocked: b.has(`${me}:${id}`) || b.has(`${id}:${me}`),
        iBlocked: b.has(`${me}:${id}`),
      });
    }
  }

  get(sid) {
    return this.people.get(String(sid));
  }

  /** May this person appear at all? */
  meets(sid) {
    const r = this.get(sid);
    return Boolean(r?.profile && !r.blocked && !r.profile.suspended);
  }

  /** May this person appear in lists the viewer did not ask for by name? */
  lists(sid) {
    return this.meets(sid) && !this.get(sid).hidden;
  }

  follows(sid) {
    return ['self', 'active'].includes(this.get(sid)?.follow);
  }

  canSeePosts(sid) {
    return this.meets(sid) && (!this.get(sid).profile.isPrivate || this.follows(sid));
  }

  canSee(post) {
    if (!post || !this.meets(post.authorId)) return false;
    if (post.authorId === this.sid) return post.state !== 'removed';
    if (post.state !== 'live') return false;
    switch (post.audience) {
      case 'everyone':
        return this.canSeePosts(post.authorId);
      case 'followers':
        return this.follows(post.authorId);
      case 'close':
        return this.get(post.authorId).close;
      case 'selected':
        return !this.get(post.authorId).hidden && (post.allowed || []).includes(this.sid);
      default:
        return false;
    }
  }

  async person(sid) {
    const r = this.get(sid);
    const p = r?.profile;
    if (!p) return null;
    return {
      id: p._id,
      username: p.username,
      name: p.name,
      avatar: await mediaLink(p.avatarKey),
      isPrivate: p.isPrivate,
      follow: r.follow,
      followsMe: Boolean(r.followsMe),
      blocked: Boolean(r.iBlocked),
    };
  }

  async posts(rows) {
    await this.know(rows.map((p) => p.authorId));
    const seen = rows.filter((p) => this.canSee(p));
    const ids = seen.map((p) => `${p._id}:${this.sid}`);
    const [likes, saves] = await Promise.all([
      Like.find({ _id: { $in: ids } }).select('_id').lean(),
      Save.find({ _id: { $in: ids } }).select('_id').lean(),
    ]);
    const [liked, saved] = [new Set(likes.map((l) => l._id)), new Set(saves.map((s) => s._id))];
    return Promise.all(
      seen.map(async (p) => {
        const mine = p.authorId === this.sid;
        return {
          id: p._id,
          author: await this.person(p.authorId),
          mine,
          kind: p.kind,
          caption: p.caption,
          createdAt: p.createdAt,
          state: p.state,
          media: await Promise.all(
            (p.media || []).map(async (m) => ({ type: m.type, w: m.w, h: m.h, ms: m.ms, url: await mediaLink(m.key), thumb: await mediaLink(m.thumb) })),
          ),
          commentsOff: p.commentsOff,
          likes: p.likes,
          comments: p.comments,
          liked: liked.has(`${p._id}:${this.sid}`),
          saved: saved.has(`${p._id}:${this.sid}`),
          ...(mine ? { audience: p.audience, allowed: p.allowed || [] } : {}),
        };
      }),
    );
  }
}
