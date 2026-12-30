import { Router } from 'express';
import { BizNumber, Business, Developer, DevApp, Review, SiteMessage, Template } from '../../models/Platform.js';
import { User } from '../../models/User.js';
import { decideNumber, phoneOf, waOf, writeAsZupLine } from '../../services/platform/business.js';
import { SOCIAL_SCOPES } from '../../services/platform/core.js';
import { decideTemplate } from '../../services/platform/templates.js';
import { bad, clean, handle, likeSafe, missing, str } from '../../services/work/errors.js';
import { openLink } from '../../services/work/files.js';

/** Super admin: what developers and businesses send in for review. Mounted behind the admin login. */
export const waiting = async () => {
  const [templates, permissions, businesses, numbers, messages] = await Promise.all([Template.countDocuments({ state: 'PENDING' }), Review.countDocuments({ state: 'pending' }), Business.countDocuments({ 'check.state': 'pending' }), BizNumber.countDocuments({ state: 'pending' }), SiteMessage.countDocuments({ done: false })]);
  return { templates, permissions, businesses, numbers, messages };
};

const by = async (Model, ids, fields) => new Map((await Model.find({ _id: { $in: [...new Set(ids)] } }).select(fields).lean()).map((r) => [String(r._id), r]));
const personOf = (u) => (u ? `${u.displayName || 'No name'} (+${waOf(u)})` : 'Deleted account');

const KINDS = {
  templates: {
    Model: Template, state: 'state', states: { pending: 'PENDING', approved: 'APPROVED', rejected: 'REJECTED', off: 'PAUSED' }, search: ['name'],
    async view(rows) {
      const biz = await by(Business, rows.map((t) => t.businessId), 'name');
      return rows.map((t) => ({ title: t.name, sub: biz.get(t.businessId)?.name || '', facts: [['Business', biz.get(t.businessId)?.name], ['Language', t.language], ['Category', t.category], ['Sent', String(t.sent)]], parts: t.parts, note: t.note, actions: { PENDING: ['approve', 'reject'], APPROVED: ['pause'], PAUSED: ['approve'], REJECTED: [] }[t.state] }));
    },
    async act(t, action, note, admin) {
      const done = await decideTemplate(t._id, { approve: 'APPROVED', reject: 'REJECTED', pause: 'PAUSED' }[action], note, admin);
      if (!done) throw bad(409, 'This was already decided. Load the page again');
      const biz = await Business.findById(t.businessId).lean();
      return [biz?.ownerId, `Your template "${t.name}" (${t.language}) was ${{ approve: 'approved. You can send it now', reject: 'not approved', pause: 'paused' }[action]}.`];
    },
  },
  permissions: {
    Model: Review, state: 'state', states: { pending: 'pending', approved: 'approved', rejected: 'rejected' }, search: ['permission'],
    async view(rows) {
      const apps = await by(DevApp, rows.map((r) => r.appId), 'name site privacyUrl about live');
      return rows.map((r) => {
        const a = apps.get(r.appId);
        return { title: SOCIAL_SCOPES[r.permission]?.title || r.permission, sub: a?.name || 'Deleted app', facts: [['App', a?.name], ['About the app', a?.about], ['Website', a?.site], ['Privacy policy', a?.privacyUrl], ['Permission', r.permission], ['Why it is needed', r.why], ['How to try it', r.steps], ['Video', r.video]], note: r.note, actions: { pending: ['approve', 'reject'], approved: ['reject'], rejected: ['approve'] }[r.state] };
      });
    },
    async act(r, action, note) {
      await Review.updateOne({ _id: r._id }, { $set: { state: action === 'approve' ? 'approved' : 'rejected', note, decidedAt: new Date() } });
      const app = await DevApp.findById(r.appId).lean();
      return [app?.ownerId, `${app?.name}: the permission "${r.permission}" was ${action === 'approve' ? 'approved' : 'not approved'}.`];
    },
  },
  businesses: {
    Model: Business, state: 'check.state', states: { pending: 'pending', approved: 'approved', rejected: 'rejected', none: 'none' }, search: ['name', 'check.legalName', 'check.regNo'], where: { _id: { $ne: 'zupline' } },
    async view(rows) {
      const owners = await by(User, rows.map((b) => b.ownerId), 'displayName phone countryCode');
      return Promise.all(rows.map(async (b) => {
        const c = b.check;
        const papers = await Promise.all((c.papers || []).map(async (p) => ({ name: p.name, size: p.size, url: await openLink({ name: p.name, key: p.key, type: 'other', mime: /\.pdf$/i.test(p.name) ? 'application/pdf' : '' }) })));
        return { title: b.name, sub: c.legalName, blocked: b.blocked, facts: [['Legal name', c.legalName], ['Registration number', c.regNo], ['Address', c.address], ['Country', c.country], ['Website', c.website], ['Email', c.email], ['Owner', personOf(owners.get(b.ownerId))]], papers, note: b.blocked ? b.blockNote : c.note, actions: [...({ pending: ['approve', 'reject'], approved: ['reject'], rejected: ['approve'] }[c.state] || []), b.blocked ? 'unblock' : 'block'] };
      }));
    },
    async act(b, action, note) {
      if (['block', 'unblock'].includes(action)) await Business.updateOne({ _id: b._id }, { $set: { blocked: action === 'block', blockNote: note } });
      else {
        await Business.updateOne({ _id: b._id }, { $set: { 'check.state': action === 'approve' ? 'approved' : 'rejected', 'check.note': note } });
        // A verified business gets the mark in the app, and may write first to more people.
        const numbers = await BizNumber.find({ businessId: b._id, test: false }).lean();
        await User.updateMany({ _id: { $in: numbers.filter((n) => n.state === 'connected').map((n) => n.userId) } }, { $set: { 'business.verified': action === 'approve' } });
        await BizNumber.updateMany({ businessId: b._id, test: false }, action === 'approve' ? { $max: { tier: 1000 } } : { $set: { tier: 250 } });
      }
      return [b.ownerId, `Your business "${b.name}" was ${{ approve: 'verified', reject: 'not verified', block: 'blocked', unblock: 'unblocked' }[action]}.`];
    },
  },
  numbers: {
    Model: BizNumber, state: 'state', states: { pending: 'pending', approved: 'connected', rejected: 'rejected', off: 'off' }, search: ['name', 'phone'], where: { official: false, test: false },
    async view(rows) {
      const biz = await by(Business, rows.map((n) => n.businessId), 'name check.state check.legalName');
      return rows.map((n) => {
        const b = biz.get(n.businessId);
        return { title: n.name, sub: phoneOf(n), facts: [['Name people will see', n.name], ['Number', phoneOf(n)], ['Business', b?.name], ['Legal name', b?.check?.legalName], ['Business verified', b?.check?.state === 'approved' ? 'Yes' : 'No'], ['May write first to', `${n.tier} people in 24 hours`]], tier: n.tier, note: n.note, actions: { pending: ['approve', 'reject'], connected: ['tier', 'turnoff'], off: ['approve'], rejected: ['approve'] }[n.state] };
      });
    },
    async act(n, action, note, _admin, body) {
      if (action === 'tier') {
        if (![250, 1000, 10_000, 100_000].includes(body.tier)) throw bad(400, 'Choose a limit');
        await BizNumber.updateOne({ _id: n._id }, { $set: { tier: body.tier } });
        return [null];
      }
      const b = await Business.findById(n.businessId).lean();
      await decideNumber(n, { approve: 'connected', reject: 'rejected', turnoff: 'off' }[action], note, b?.check?.state === 'approved');
      return [b?.ownerId, `The number "${n.name}" was ${{ approve: 'approved. It can send messages now', reject: 'not approved', turnoff: 'turned off' }[action]}.`];
    },
  },
  apps: {
    Model: DevApp, state: 'blocked', states: { approved: false, off: true }, search: ['name', 'email'],
    async view(rows) {
      const [owners, devs] = await Promise.all([by(User, rows.map((a) => a.ownerId), 'displayName phone countryCode'), by(Developer, rows.map((a) => a.ownerId), 'name email company')]);
      return rows.map((a) => ({ title: a.name, sub: a.email, facts: [['App ID', a._id], ['Products', a.products.join(', ')], ['Live', a.live ? 'Yes' : 'No, in development'], ['About', a.about], ['Website', a.site], ['Privacy policy', a.privacyUrl], ['Owner', personOf(owners.get(a.ownerId))], ['Developer', [devs.get(a.ownerId)?.name, devs.get(a.ownerId)?.company, devs.get(a.ownerId)?.email].filter(Boolean).join(', ')]], note: a.blockNote, actions: [a.blocked ? 'unblock' : 'block'] }));
    },
    async act(a, action, note) {
      await DevApp.updateOne({ _id: a._id }, { $set: { blocked: action === 'block', blockNote: action === 'block' ? note : '', ...(action === 'block' ? { live: false } : {}) } });
      return [a.ownerId, `Your app "${a.name}" was ${action === 'block' ? 'blocked' : 'unblocked'}.`];
    },
  },
  messages: {
    Model: SiteMessage, state: 'done', states: { pending: false, approved: true }, search: ['name', 'email', 'text'],
    view: async (rows) => rows.map((m) => ({ title: m.name, sub: m.topic, facts: [['Email', m.email], ['Message', m.text]], actions: m.done ? [] : ['done'] })),
    async act(m) {
      await SiteMessage.updateOne({ _id: m._id }, { $set: { done: true } });
      return [null];
    },
  },
};
const kindOf = (req) => {
  if (!Object.hasOwn(KINDS, req.params.kind)) throw missing();
  return KINDS[req.params.kind];
};
const deep = (o, path) => path.split('.').reduce((v, k) => v?.[k], o);

export function adminReviews(log) {
  const router = Router();
  router.get('/:kind', handle(async (req) => {
    const k = kindOf(req);
    const filter = { ...k.where };
    const state = str(req.query.state);
    if (Object.hasOwn(k.states, state)) filter[k.state] = k.states[state];
    const q = str(req.query.q, 60).trim();
    if (q) filter.$or = k.search.map((f) => ({ [f]: { $regex: likeSafe(q), $options: 'i' } }));
    const skip = Math.min(Number(req.query.before) || 0, 100_000);
    const rows = await k.Model.find(filter).sort({ createdAt: state === 'pending' ? 1 : -1, _id: 1 }).skip(skip).limit(26).lean();
    const page = rows.slice(0, 25);
    const views = await k.view(page);
    const name = (r) => Object.entries(k.states).find(([, v]) => v === deep(r, k.state))?.[0] || 'none';
    return { items: page.map((r, i) => ({ id: r._id, state: views[i].blocked ? 'off' : name(r), at: r.updatedAt, ...views[i] })), next: rows.length > 25 ? String(skip + 25) : null };
  }));
  router.post('/:kind/:id', handle(async (req) => {
    const k = kindOf(req);
    const row = await k.Model.findOne({ $and: [{ _id: str(req.params.id) }, k.where || {}] }).lean();
    if (!row) throw missing();
    const action = str(req.body?.action);
    const [view] = await k.view([row]);
    if (!view.actions.includes(action)) throw bad(409, 'This was already decided. Load the page again');
    const note = clean(req.body?.note, 500);
    if (['reject', 'pause', 'block', 'turnoff'].includes(action) && !note) throw bad(400, 'Write the reason. The developer will see it');
    const [owner, line] = await k.act(row, action, note, req.admin._id, req.body || {});
    await log(req, `${action[0].toUpperCase()}${action.slice(1)} ${req.params.kind.replace(/e?s$/, (e) => (e === 'es' && req.params.kind !== 'businesses' ? 'e' : ''))}: ${view.title}`, row._id, note);
    if (owner && line) {
      const user = await User.findById(owner).lean();
      if (user) await writeAsZupLine(user, [line, note && `Reason: ${note}`].filter(Boolean).join('\n')).catch((err) => console.error('[platform] owner not told', err.message));
    }
  }));
  return router;
}
