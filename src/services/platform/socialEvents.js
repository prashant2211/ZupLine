import { DevApp, Grant } from '../../models/Platform.js';
import { send } from './hooks.js';

/** Tells the apps a person connected about comments, likes and new followers. */
const FIELDS = { comment: ['comments', 'manage_comments'], reply: ['comments', 'manage_comments'], like: ['likes', 'basic'], comment_like: ['likes', 'basic'], follow: ['follows', 'basic'] };

export async function socialEvent({ to, from, type, postId, commentId, text }) {
  const [field, scope] = FIELDS[type] || [];
  if (!field) return;
  const grants = await Grant.find({ profileId: to, scopes: scope }).lean();
  if (!grants.length) return;
  const who = { id: from._id, username: from.username };
  const value = field === 'comments' ? { id: commentId, text, from: who, media: { id: postId }, ...(type === 'reply' ? { is_reply: true } : {}) } : { from: who, ...(postId ? { media: { id: postId } } : {}), ...(commentId ? { comment_id: commentId } : {}) };
  for (const app of await DevApp.find({ _id: { $in: grants.map((g) => g.appId) }, blocked: false, products: 'social' }).lean()) {
    const hook = app.hooks?.social;
    if (!hook?.url || !hook.fields.includes(field)) continue;
    await send(app, { product: 'social', event: field, url: hook.url, body: { object: app.compat ? 'instagram' : 'zupline_social', entry: [{ id: to, time: Math.floor(Date.now() / 1000), changes: [{ field, value }] }] } });
  }
}
