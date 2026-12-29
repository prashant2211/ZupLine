import crypto from 'crypto';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { Admin, AdminLog } from '../models/Admin.js';
import { Call } from '../models/Call.js';
import { Message as ChatMessage } from '../models/Message.js';
import { Post, Report, SocialProfile } from '../models/Social.js';
import { User } from '../models/User.js';
import { Audit, Company, Invite, Meeting, Member, Message, Room, Team } from '../models/Work.js';
import { hasCustomTurn } from '../services/calls/ice.js';
import { isPushReady, notifyWorkPush } from '../services/push/fcm.js';
import { emitToUsers } from '../services/realtime.js';
import { listReports, settleReport } from '../services/social/reports.js';
import { newId } from '../services/social/posts.js';
import { checkPassword, checkTotp, hashPassword, newTotpSecret, totpLink } from '../services/admin/login.js';
import { openCompany } from '../services/work/access.js';
import { answerErrors, bad, before, clean, handle, likeSafe, missing, str } from '../services/work/errors.js';
import { openLink, pictureLink } from '../services/work/files.js';
import { canRecord, meetReady } from '../services/work/meetings.js';

/**
 * The super admin site. Its logins are separate from the app: another collection, another
 * signing key, and a phone account can never become one. It shows companies and numbers,
 * never what people write.
 */
const router = Router();
const signKey = crypto.createHmac('sha256', env.jwtSecret).update('zupline-super-admin-v1').digest('hex');
const FREE_TRIES = 5;

const perIp = new Map(); // ip -> { n, since }
function slowDown(ip) {
  const now = Date.now();
  const row = perIp.get(ip);
  if (!row || now - row.since > 900_000) perIp.set(ip, { n: 1, since: now });
  else if (++row.n > 20) throw bad(429, 'Too many tries. Wait 15 minutes');
}
setInterval(() => {
  for (const [ip, r] of perIp) if (Date.now() - r.since > 900_000) perIp.delete(ip);
}, 300_000).unref();

const log = (req, what, target = '', detail = '') =>
  AdminLog.create({ _id: newId(), by: req.admin?._id || '', what, target, detail: String(detail).slice(0, 500), ip: req.ip });

router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

router.post('/login', handle(async (req) => {
  slowDown(req.ip);
  const email = str(req.body?.email, 120).trim().toLowerCase();
  // The try is counted before the password is checked, so parallel guesses gain nothing.
  const a = await Admin.findOneAndUpdate(
    { _id: email, $or: [{ lockedUntil: null }, { lockedUntil: { $lte: new Date() } }] },
    { $inc: { fails: 1 } },
    { new: true },
  ).lean();
  const right = await checkPassword(str(req.body?.password, 200), a?.passHash);
  const fail = async (message, extra) => {
    if (a && a.fails >= FREE_TRIES) await Admin.updateOne({ _id: a._id }, { $set: { lockedUntil: new Date(Date.now() + 900_000), fails: 0 } });
    throw bad(401, message, extra);
  };
  if (!a || !right) await fail('Wrong email or password, or too many tries');
  if (a.totpOn) {
    const code = str(req.body?.code, 6);
    if (!code) {
      await Admin.updateOne({ _id: a._id }, { $inc: { fails: -1 } });
      throw bad(401, 'Enter the code from your authenticator app', { needCode: true });
    }
    const step = checkTotp(a.totpSecret, code, a.totpLast);
    if (!step || !(await Admin.updateOne({ _id: a._id, totpLast: { $lt: step } }, { $set: { totpLast: step } })).modifiedCount) await fail('Wrong code', { needCode: true });
  }
  await Admin.updateOne({ _id: a._id }, { $set: { fails: 0, lockedUntil: null, lastLoginAt: new Date() } });
  req.admin = a;
  await log(req, 'Signed in');
  return { token: jwt.sign({ sub: a._id, round: a.round }, signKey, { expiresIn: '8h', audience: 'super-admin' }), name: a.name, email: a._id };
}));

router.use((req, _res, next) => {
  (async () => {
    let claim;
    try {
      claim = jwt.verify((req.get('authorization') || '').replace(/^Bearer /, ''), signKey, { audience: 'super-admin', algorithms: ['HS256'] });
    } catch {
      throw bad(401, 'Sign in again');
    }
    req.admin = await Admin.findById(String(claim.sub)).lean();
    if (!req.admin || req.admin.round !== claim.round) throw bad(401, 'Sign in again');
  })().then(() => next(), next);
});

// ---------------------------------------------------------------- my account

router.get('/me', handle(async (req) => ({ name: req.admin.name, email: req.admin._id, totp: req.admin.totpOn })));

router.post('/password', handle(async (req) => {
  if (!(await checkPassword(str(req.body?.old, 200), req.admin.passHash))) throw bad(400, 'The old password is wrong');
  const next = str(req.body?.next, 200);
  if (next.length < 12) throw bad(400, 'Use at least 12 characters');
  await Admin.updateOne({ _id: req.admin._id }, { $set: { passHash: await hashPassword(next) }, $inc: { round: 1 } });
  await log(req, 'Changed the password');
}));

router.post('/totp', handle(async (req) => {
  if (!(await checkPassword(str(req.body?.password, 200), req.admin.passHash))) throw bad(400, 'The password is wrong');
  if (req.body?.on === false) {
    await Admin.updateOne({ _id: req.admin._id }, { $set: { totpOn: false }, $unset: { totpSecret: 1 } });
    await log(req, 'Turned off the second step');
    return { totp: false };
  }
  if (!req.body?.code) {
    const secret = newTotpSecret();
    await Admin.updateOne({ _id: req.admin._id }, { $set: { totpSecret: secret, totpOn: false } });
    return { secret, link: totpLink(req.admin._id, secret) };
  }
  if (!checkTotp(req.admin.totpSecret, str(req.body.code, 6), 0)) throw bad(400, 'Wrong code');
  await Admin.updateOne({ _id: req.admin._id }, { $set: { totpOn: true } });
  await log(req, 'Turned on the second step');
  return { totp: true };
}));

// ---------------------------------------------------------------- overview

router.get('/stats', handle(async () => {
  const day = new Date(Date.now() - 86_400_000);
  const week = new Date(Date.now() - 7 * 86_400_000);
  const [users, newUsers, activeUsers, states, seats, storage, workMessages, live, chatMessages, calls, profiles, posts, reports] = await Promise.all([
    User.estimatedDocumentCount(),
    User.countDocuments({ createdAt: { $gt: week } }),
    User.countDocuments({ lastSeenAt: { $gt: day } }),
    Company.aggregate([{ $group: { _id: '$state', n: { $sum: 1 } } }]),
    Member.countDocuments({ active: true }),
    Company.aggregate([{ $group: { _id: null, n: { $sum: '$storage' } } }]),
    Message.estimatedDocumentCount(),
    Meeting.countDocuments({ live: true }),
    ChatMessage.estimatedDocumentCount(),
    Call.estimatedDocumentCount(),
    SocialProfile.estimatedDocumentCount(),
    Post.estimatedDocumentCount(),
    Report.countDocuments({ state: 'open' }),
  ]);
  const by = Object.fromEntries(states.map((s) => [s._id, s.n]));
  return {
    users: { total: users, week: newUsers, today: activeUsers },
    companies: { pending: by.pending || 0, approved: by.approved || 0, rejected: by.rejected || 0, suspended: by.suspended || 0 },
    work: { people: seats, storage: storage[0]?.n || 0, messages: workMessages, liveMeetings: live },
    chats: { messages: chatMessages, calls },
    social: { profiles, posts, reports },
    server: {
      database: mongoose.connection.readyState === 1, push: isPushReady(), callRelay: hasCustomTurn(), meetings: meetReady(), recording: canRecord(),
      upSince: new Date(Date.now() - process.uptime() * 1000), memoryMb: Math.round(process.memoryUsage().rss / 1048576), node: process.version,
    },
  };
}));

// ---------------------------------------------------------------- companies

const row = (c) => ({ id: c._id, name: c.name, legalName: c.legalName, state: c.state, country: c.country, email: c.email, members: c.members, maxMembers: c.maxMembers, storage: c.storage, maxStorage: c.maxStorage, createdAt: c.createdAt });

router.get('/companies', handle(async (req) => {
  const filter = { ...before(req) };
  if (['pending', 'approved', 'rejected', 'suspended'].includes(req.query.state)) filter.state = req.query.state;
  const q = str(req.query.q, 80).trim();
  if (q) filter.$or = ['name', 'legalName', 'email', 'regNo', 'taxId'].map((k) => ({ [k]: { $regex: likeSafe(q), $options: 'i' } }));
  const rows = await Company.find(filter).sort({ _id: -1 }).limit(50).lean();
  return { companies: rows.map(row), next: rows.length === 50 ? rows.at(-1)._id : null };
}));

const company = async (req) => {
  const c = await Company.findById(str(req.params.id)).lean();
  if (!c) throw missing();
  return c;
};

router.get('/companies/:id', handle(async (req) => {
  const c = await company(req);
  const [owner, same, teams, rooms, messages, meetings, invites, logs, history] = await Promise.all([
    User.findById(c.ownerId).select('displayName phone countryCode createdAt lastSeenAt').lean(),
    Company.find({ _id: { $ne: c._id }, $or: [{ name: { $regex: `^${likeSafe(c.name)}$`, $options: 'i' } }, ...(c.regNo ? [{ regNo: c.regNo }] : []), { ownerId: c.ownerId }] }).limit(10).lean(),
    Team.countDocuments({ companyId: c._id }),
    Room.countDocuments({ companyId: c._id, kind: 'channel' }),
    Message.countDocuments({ companyId: c._id }),
    Meeting.countDocuments({ companyId: c._id }),
    Invite.countDocuments({ companyId: c._id }),
    AdminLog.find({ target: c._id }).sort({ _id: -1 }).limit(50).lean(),
    Audit.find({ companyId: c._id }).sort({ _id: -1 }).limit(50).lean(),
  ]);
  return {
    company: {
      ...row(c), logo: await pictureLink(c.logoKey), regNo: c.regNo, taxId: c.taxId, industry: c.industry, size: c.size, phone: c.phone, website: c.website, address: c.address,
      about: c.about, policy: c.policy, reviewNote: c.reviewNote, reviewedAt: c.reviewedAt,
      papers: await Promise.all((c.papers || []).map(async (p) => ({ name: p.name, size: p.size, url: await openLink({ name: p.name, key: p.key, type: 'other', mime: /\.pdf$/i.test(p.name) ? 'application/pdf' : '' }) }))),
    },
    owner: owner && { name: owner.displayName, phone: `${owner.countryCode} ${owner.phone}`, createdAt: owner.createdAt, lastSeenAt: owner.lastSeenAt },
    // Warns about a second registration under the same name, number or owner.
    alike: same.map(row),
    use: { teams, channels: rooms, messages, meetings, invites },
    log: logs.map((l) => ({ at: l.createdAt, by: l.by, what: l.what, detail: l.detail })),
    history: history.map((h) => ({ at: h.createdAt, by: h.name, what: h.what, detail: h.detail })),
  };
}));

router.get('/companies/:id/people', handle(async (req) => {
  const q = str(req.query.q, 60).trim().toLowerCase();
  const after = str(req.query.after, 60);
  const filter = { companyId: str(req.params.id), active: true };
  if (after) filter.nameKey = { $gt: after };
  if (q) filter.$or = [{ nameKey: { $regex: likeSafe(q) } }, { phone: { $regex: likeSafe(q.replace(/\D/g, '') || 'none') } }];
  const rows = await Member.find(filter).sort({ nameKey: 1 }).limit(50).lean();
  return { people: rows.map((m) => ({ id: m.userId, name: m.name, phone: m.phone, role: m.role, title: m.title, department: m.department, since: m.createdAt })), next: rows.length === 50 ? rows.at(-1).nameKey : null };
}));

const DECISIONS = {
  approve: { from: ['pending', 'rejected'], state: 'approved', line: 'is approved. Open Work to start' },
  reject: { from: ['pending'], state: 'rejected', line: 'was not approved. Open Work to see why', needNote: true },
  suspend: { from: ['approved'], state: 'suspended', line: 'was suspended', needNote: true },
  restore: { from: ['suspended'], state: 'approved', line: 'is active again' },
};

router.post('/companies/:id/decision', handle(async (req) => {
  const c = await company(req);
  const what = Object.hasOwn(DECISIONS, str(req.body?.action)) ? DECISIONS[req.body.action] : null;
  if (!what || !what.from.includes(c.state)) throw bad(409, 'This company is not waiting for that. Load the page again');
  const note = clean(req.body?.note, 500);
  if (what.needNote && !note) throw bad(400, 'Write the reason. The company will see it');
  if (what.state === 'approved') await openCompany(c, note);
  else await Company.updateOne({ _id: c._id }, { $set: { state: what.state, reviewNote: note, reviewedAt: new Date() } });
  await log(req, `${req.body.action[0].toUpperCase()}${req.body.action.slice(1)}: ${c.name}`, c._id, note);
  const people = what.from.includes('pending') ? [c.ownerId] : (await Member.find({ companyId: c._id, active: true }).select('userId').lean()).map((m) => m.userId);
  emitToUsers(people, { t: 'work.company', companyId: c._id });
  void notifyWorkPush([c.ownerId], { title: 'ZupLine Work', body: `${c.name} ${what.line}`, companyId: c._id }).catch(() => {});
  return { state: what.state };
}));

router.patch('/companies/:id', handle(async (req) => {
  const c = await company(req);
  const set = {};
  const { maxMembers, maxStorageGb } = req.body || {};
  if (maxMembers !== undefined) {
    if (!Number.isInteger(maxMembers) || maxMembers < 1 || maxMembers > 1_000_000) throw bad(400, 'Enter how many people it may have');
    set.maxMembers = maxMembers;
  }
  if (maxStorageGb !== undefined) {
    if (!Number.isFinite(maxStorageGb) || maxStorageGb <= 0 || maxStorageGb > 1_000_000) throw bad(400, 'Enter the storage in GB');
    set.maxStorage = Math.round(maxStorageGb * 1024 ** 3);
  }
  await Company.updateOne({ _id: c._id }, { $set: set });
  await log(req, 'Changed the limits', c._id, `people ${set.maxMembers ?? c.maxMembers}, storage ${Math.round((set.maxStorage ?? c.maxStorage) / 1024 ** 3)} GB`);
}));

// ---------------------------------------------------------------- users, reports, log

router.get('/users', handle(async (req) => {
  const q = str(req.query.q, 40).trim();
  const digits = q.replace(/\D/g, '');
  const filter = !q ? {} : digits.length >= 4 ? { phone: { $regex: `${digits.slice(-10)}$` } } : { displayName: { $regex: `^${likeSafe(q)}`, $options: 'i' } };
  const rows = await User.find(filter).sort({ createdAt: -1 }).limit(50).select('displayName phone countryCode createdAt lastSeenAt devices.platform').lean();
  const seats = await Member.find({ userId: { $in: rows.map((u) => String(u._id)) }, active: true }).select('userId companyId').lean();
  const names = new Map((await Company.find({ _id: { $in: seats.map((s) => s.companyId) } }).select('name').lean()).map((c) => [c._id, c.name]));
  return {
    users: rows.map((u) => ({
      id: String(u._id), name: u.displayName, phone: `${u.countryCode} ${u.phone}`, createdAt: u.createdAt, lastSeenAt: u.lastSeenAt,
      phones: [...new Set((u.devices || []).map((d) => d.platform).filter(Boolean))], companies: seats.filter((s) => s.userId === String(u._id)).map((s) => names.get(s.companyId)).filter(Boolean),
    })),
  };
}));

router.get('/reports', handle(async () => ({ items: await listReports() })));
router.post('/reports/:id', handle(async (req) => {
  const id = str(req.params.id, 120);
  if (!(await settleReport(id, req.body?.remove === true))) throw missing();
  await log(req, req.body?.remove === true ? 'Removed reported content' : 'Kept reported content', id);
}));

router.get('/log', handle(async (req) => {
  const rows = await AdminLog.find(before(req)).sort({ _id: -1 }).limit(100).lean();
  return { items: rows.map((l) => ({ id: l._id, at: l.createdAt, by: l.by, what: l.what, detail: l.detail, ip: l.ip })), next: rows.length === 100 ? rows.at(-1)._id : null };
}));

router.use(answerErrors);
export default router;
