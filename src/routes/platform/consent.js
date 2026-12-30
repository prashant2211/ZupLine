import { Router } from 'express';
import { AuthCode, DevApp, Grant, Review } from '../../models/Platform.js';
import { SocialProfile } from '../../models/Social.js';
import { Company, Member, Room } from '../../models/Work.js';
import { hashOf, roleIn, secretText, SOCIAL_SCOPES, socialScopes, WORK_SCOPES } from '../../services/platform/core.js';
import { needWeb, web, WebError } from '../../services/platform/web.js';
import { tryPin } from '../../services/work/lock.js';

/** What the "Allow this app?" page of the developer site asks and answers. */
const router = Router();
const str = (v) => (typeof v === 'string' ? v : '');

async function read(q, userId) {
  const app = await DevApp.findById(str(q.client_id)).lean();
  if (!app || app.blocked) throw new WebError(404, 'This app does not exist, or was turned off');
  const work = q.product === 'work';
  if (!app.products.includes(work ? 'work' : 'social')) throw new WebError(400, `${app.name} has not added ${work ? 'Work' : 'Social'} to its app`);
  const redirect = str(q.redirect_uri) || (app.redirects.length === 1 ? app.redirects[0] : '');
  // Only an address the developer wrote down before. Anything else could steal the code.
  if (!app.redirects.includes(redirect)) throw new WebError(400, 'The redirect_uri is not in the settings of this app');
  const role = roleIn(app, userId);
  if (!app.live && !role) throw new WebError(403, `${app.name} is still in development. Only people of the app can use it`);
  if (str(q.code_challenge) && str(q.code_challenge_method) !== 'S256') throw new WebError(400, 'code_challenge_method must be S256');
  const all = work ? WORK_SCOPES : SOCIAL_SCOPES;
  const asked = work ? [...new Set(str(q.scope).split(/[\s,]+/).filter(Boolean))] : [...new Set(['basic', ...socialScopes(q.scope)])];
  const unknown = asked.filter((s) => !Object.hasOwn(all, s));
  if (unknown.length) throw new WebError(400, `Unknown permission: ${unknown.join(', ')}`);
  if (work && !asked.length) throw new WebError(400, 'The app did not ask for any permission');
  let scopes = asked;
  if (!work && !role) {
    const ok = new Set((await Review.find({ appId: app._id, state: 'approved' }).select('permission').lean()).map((r) => r.permission));
    scopes = asked.filter((s) => all[s].open || ok.has(s));
  }
  return { app, work, redirect, scopes, state: str(q.state).slice(0, 2000), challenge: str(q.code_challenge).slice(0, 128) };
}
const back = (redirect, values) => {
  const u = new URL(redirect);
  for (const [k, v] of Object.entries(values)) if (v) u.searchParams.set(k, v);
  return u.href;
};
const adminIn = (userId) => Member.find({ userId, active: true, role: { $in: ['owner', 'admin'] } }).lean();
const openRooms = (companyId) => Room.find({ companyId, kind: 'channel', isPrivate: false, archived: false }).sort({ name: 1 }).select('name').limit(300).lean();

router.get('/', needWeb, web(async (req) => {
  const me = String(req.user._id);
  const c = await read(req.query, me);
  const out = { app: { id: c.app._id, name: c.app.name, about: c.app.about, site: c.app.site, privacy: c.app.privacyUrl, terms: c.app.termsUrl, icon: Boolean(c.app.iconKey), live: c.app.live }, work: c.work, back: new URL(c.redirect).host, scopes: c.scopes.map((s) => ({ id: s, title: c.work ? WORK_SCOPES[s] : SOCIAL_SCOPES[s].title })) };
  if (!c.work) {
    const p = await SocialProfile.findOne({ userId: me }).lean();
    return { ...out, profile: p ? { username: p.username, name: p.name } : null };
  }
  const companies = await Company.find({ _id: { $in: (await adminIn(me)).map((m) => m.companyId) }, state: 'approved' }).select('name').lean();
  const wantsRoom = c.scopes.includes('incoming-webhook');
  return { ...out, wantsRoom, companies: await Promise.all(companies.map(async (x) => ({ id: x._id, name: x.name, rooms: wantsRoom ? (await openRooms(x._id)).map((r) => ({ id: r._id, name: r.name })) : [] }))) };
}));

router.post('/', needWeb, web(async (req) => {
  const me = String(req.user._id);
  const b = req.body || {};
  const c = await read(b, me);
  if (b.allow !== true) return { to: back(c.redirect, { error: 'access_denied', error_reason: 'user_denied', error_description: 'The person did not allow it', state: c.state }) };
  const row = { appId: c.app._id, userId: me, redirect: c.redirect, scopes: c.scopes, challenge: c.challenge, expiresAt: new Date(Date.now() + 600_000) };
  if (c.work) {
    const seat = (await adminIn(me)).find((m) => m.companyId === b.companyId);
    if (!seat || !(await Company.exists({ _id: b.companyId, state: 'approved' }))) throw new WebError(403, 'Only an admin of the company can add apps');
    if (c.scopes.includes('incoming-webhook')) {
      if (!(await openRooms(seat.companyId)).some((r) => r._id === b.roomId)) throw new WebError(400, 'Choose a channel');
      row.roomId = b.roomId;
    }
    const pin = await tryPin(me, str(b.pin));
    if (pin.missing) throw new WebError(400, 'Choose a Work PIN in the ZupLine app first');
    if (pin.waitMins) throw new WebError(429, `Too many wrong tries. Wait ${pin.waitMins} min`);
    if (!pin.ok) throw new WebError(400, 'Wrong Work PIN');
    row.companyId = seat.companyId;
  } else {
    const p = await SocialProfile.findOne({ userId: me }).lean();
    if (!p || p.suspended) throw new WebError(400, 'Set up your Social profile in the ZupLine app first');
    await Grant.updateOne({ _id: `${c.app._id}:${me}` }, { $set: { appId: c.app._id, userId: me, profileId: p._id, scopes: c.scopes } }, { upsert: true });
  }
  const code = secretText(36);
  await AuthCode.create({ _id: hashOf(code), ...row });
  return { to: back(c.redirect, { code, state: c.state }) };
}));

export default router;
