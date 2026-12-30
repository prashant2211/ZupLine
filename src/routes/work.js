import express, { Router } from 'express';
import { User } from '../models/User.js';
import { Audit, Company, Invite, Member } from '../models/Work.js';
import { requireAuth } from '../middleware/auth.js';
import { workRateLimit } from '../middleware/rateLimit.js';
import { OtpError, requestOtp, verifyOtp } from '../services/otp/otp.js';
import { notifyWorkPush } from '../services/push/fcm.js';
import { emitToUsers } from '../services/realtime.js';
import { newId } from '../services/social/posts.js';
import { noteActivity, usesChanged } from '../services/admin/people.js';
import { acceptInvite, digitsOf, keyOfName, person, removeMember, Seat } from '../services/work/access.js';
import { answerErrors, bad, before, clean, denied, handle, likeSafe, missing, str, when } from '../services/work/errors.js';
import { dropKeys, keyFor, pictureLink, putLink, sizeOf } from '../services/work/files.js';
import { closeSession, hasPin, isOpen, openSession, setPin, tryPin } from '../services/work/lock.js';
import { canRecord, meetReady, onHook } from '../services/work/meetings.js';
import roomRoutes from './workRooms.js';
import fileRoutes from './workFiles.js';
import meetingRoutes from './workMeetings.js';

const router = Router();

/** LiveKit signs what it sends, so this one route has no login. */
router.post('/hooks/livekit', express.text({ type: '*/*', limit: '1mb' }), (req, res) => {
  onHook(typeof req.body === 'string' ? req.body : JSON.stringify(req.body), req.get('authorization') || '')
    .then(() => res.json({ ok: true }))
    .catch((err) => {
      console.error('[work] hook failed', err.message);
      res.status(401).json({ error: 'Refused' });
    });
});

router.use(requireAuth, workRateLimit);
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const uidOf = (req) => String(req.user._id);
const PIN = /^\d{4}$/;
const tokenOf = (req) => req.get('x-work-token') || '';

// ---------------------------------------------------------------- before the PIN

async function companyCard(c) {
  return { id: c._id, name: c.name, logo: await pictureLink(c.logoKey), state: c.state, note: c.state === 'approved' ? '' : c.reviewNote, about: c.about };
}

router.get('/me', handle(async (req) => {
  const uid = uidOf(req);
  const [seats, owned, invites, pin, open] = await Promise.all([
    Member.find({ userId: uid, active: true }).lean(),
    Company.find({ ownerId: uid }).sort({ _id: -1 }).limit(10).lean(),
    Invite.find({ phone: digitsOf(req.user) }).limit(20).lean(),
    hasPin(uid),
    isOpen(tokenOf(req), uid),
  ]);
  const companies = new Map((await Company.find({ _id: { $in: [...seats.map((s) => s.companyId), ...invites.map((i) => i.companyId)] } }).lean()).map((c) => [c._id, c]));
  const joined = seats.map((s) => companies.get(s.companyId)).filter((c) => c && c.state !== 'pending' && c.state !== 'rejected');
  return {
    hasPin: pin, open, meetings: meetReady(), recording: canRecord(),
    companies: await Promise.all(joined.map(async (c) => ({ ...(await companyCard(c)), role: seats.find((s) => s.companyId === c._id).role }))),
    applications: await Promise.all(owned.filter((c) => ['pending', 'rejected'].includes(c.state)).map(companyCard)),
    invites: await Promise.all(
      invites.filter((i) => companies.get(i.companyId)?.state === 'approved').map(async (i) => ({ ...(await companyCard(companies.get(i.companyId))), role: i.role })),
    ),
  };
}));

router.post('/pin', handle(async (req) => {
  const uid = uidOf(req);
  const pin = str(req.body?.pin);
  if (!PIN.test(pin)) throw bad(400, 'The PIN is 4 digits');
  if (await hasPin(uid)) {
    // Changing it needs Work to be open, and the old PIN as well.
    const was = await tryPin(uid, str(req.body?.old));
    if (was.waitMins) throw bad(429, `Too many wrong tries. Wait ${was.waitMins} min`);
    if (!was.ok) throw bad(401, 'The old PIN is wrong');
  }
  await setPin(uid, pin);
  return { token: await openSession(uid) };
}));

router.post('/open', handle(async (req) => {
  const uid = uidOf(req);
  const pin = str(req.body?.pin);
  if (!PIN.test(pin)) throw bad(400, 'The PIN is 4 digits');
  const out = await tryPin(uid, pin);
  if (out.missing) throw bad(428, 'Choose a Work PIN first');
  if (out.waitMins) throw bad(429, `Too many wrong tries. Wait ${out.waitMins} min`, { waitMins: out.waitMins });
  if (!out.ok) throw bad(401, out.left ? `Wrong PIN. ${out.left} ${out.left === 1 ? 'try' : 'tries'} left` : 'Wrong PIN. Work is locked for a few minutes');
  return { token: await openSession(uid) };
}));

router.post('/close', handle((req) => closeSession(tokenOf(req)).then(() => null)));

/** A forgotten PIN is replaced with a code sent to this account's own number. */
const otpFor = (user) => ({ phone: user.phone, countryCode: user.countryCode, purpose: 'work-pin' });
const otpErrors = (err) => {
  throw err instanceof OtpError ? bad(err.status, err.message) : err;
};
router.post('/pin/forgot', handle((req) => requestOtp(otpFor(req.user)).catch(otpErrors)));
router.post('/pin/reset', handle(async (req) => {
  const pin = str(req.body?.pin);
  if (!PIN.test(pin)) throw bad(400, 'The PIN is 4 digits');
  await verifyOtp({ ...otpFor(req.user), otp: str(req.body?.otp) }).catch(otpErrors);
  await setPin(uidOf(req), pin);
  return { token: await openSession(uidOf(req)) };
}));

const FIELDS = { name: 80, legalName: 120, regNo: 60, taxId: 60, industry: 60, size: 30, email: 120, phone: 30, website: 160, address: 300, country: 60, about: 400 };
const readCompany = (b, keys = Object.keys(FIELDS)) => Object.fromEntries(keys.filter((k) => b[k] !== undefined).map((k) => [k, clean(b[k], FIELDS[k])]));

/** Papers for the registration go up first; the answer has the links to send them to. */
router.post('/papers', handle(async (req) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length || items.length > 5) throw bad(400, 'Add 1 to 5 papers');
  return {
    papers: await Promise.all(items.map(async (i) => {
      const name = clean(i?.name, 120);
      if (!/\.(pdf|jpe?g|png|webp|heic)$/i.test(name)) throw bad(400, 'Papers can be PDF or photos');
      if (!Number.isInteger(i.size) || i.size < 1 || i.size > 15 * 1024 * 1024) throw bad(413, 'Each paper can be up to 15 MB');
      const key = keyFor(`applicant-${uidOf(req)}`, { space: 'registration', name });
      return { key, name, url: await putLink(key, i.size) };
    })),
  };
}));

router.post('/companies', handle(async (req) => {
  const b = req.body || {};
  const uid = uidOf(req);
  const fields = readCompany(b);
  for (const [k, label] of [['name', 'the company name'], ['email', 'a work email'], ['address', 'the address'], ['country', 'the country']]) {
    if (!fields[k]) throw bad(400, `Enter ${label}`);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(fields.email)) throw bad(400, 'Enter a valid email');
  const again = str(b.id) ? await Company.findOne({ _id: str(b.id), ownerId: uid, state: 'rejected' }).lean() : null;
  if (!again && (await Company.countDocuments({ ownerId: uid, state: 'pending' })) >= 1) throw bad(409, 'You already have a registration waiting for approval');
  if (!again && (await Company.countDocuments({ ownerId: uid })) >= 5) throw bad(409, 'You have registered the most companies one number can have');
  const papers = [];
  const own = new RegExp(`^work/applicant-${uid}/registration/[0-9a-f]{32}\\.[a-z]+$`);
  for (const p of (Array.isArray(b.papers) ? b.papers : []).slice(0, 5)) {
    const key = str(p?.key, 200);
    const size = own.test(key) ? await sizeOf(key) : -1;
    if (size < 1) throw bad(400, 'A paper did not arrive. Add it again');
    papers.push({ key, name: clean(p.name, 120), size });
  }
  if (again) {
    await Company.updateOne({ _id: again._id }, { $set: { ...fields, state: 'pending', reviewNote: '', ...(papers.length ? { papers } : {}) } });
    if (papers.length) void dropKeys((again.papers || []).map((p) => p.key));
    noteActivity('work', uid, 'Sent a company registration again', fields.name);
    return { id: again._id, state: 'pending' };
  }
  const _id = newId();
  const name = clean(b.yourName, 60) || req.user.displayName || 'Owner';
  await Company.create({ _id, ...fields, papers, ownerId: uid });
  await Member.create({ _id: `${_id}:${uid}`, companyId: _id, userId: uid, name, nameKey: keyOfName(name), phone: digitsOf(req.user), role: 'owner', title: clean(b.yourTitle, 60) });
  usesChanged([uid]);
  noteActivity('work', uid, 'Registered a company', fields.name);
  return { id: _id, state: 'pending' };
}));

router.post('/invites/:company', handle(async (req) => {
  const invite = await Invite.findById(`${str(req.params.company)}:${digitsOf(req.user)}`).lean();
  if (!invite) throw missing();
  if (req.body?.accept !== true) return void (await Invite.deleteOne({ _id: invite._id }));
  const company = await acceptInvite(invite, req.user);
  usesChanged([uidOf(req)]);
  noteActivity('work', uidOf(req), 'Joined a company', company.name);
  emitToUsers([invite.by], { t: 'work.people', companyId: company._id });
  return { id: company._id };
}));

// ---------------------------------------------------------------- behind the PIN

const inside = Router({ mergeParams: true });
router.use('/c/:company', inside);
inside.use((req, _res, next) => {
  (async () => {
    if (!(await isOpen(tokenOf(req), uidOf(req)))) throw bad(423, 'Enter your Work PIN');
    req.seat = await Seat.find(str(req.params.company), uidOf(req));
  })().then(() => next(), next);
});

async function fullCompany(seat) {
  const c = seat.company;
  return {
    ...(await companyCard(c)), role: seat.member.role, policy: c.policy, members: c.members,
    ...(seat.isAdmin
      ? { ...Object.fromEntries(Object.keys(FIELDS).map((k) => [k, c[k]])), maxMembers: c.maxMembers, storage: c.storage, maxStorage: c.maxStorage, ownerId: c.ownerId }
      : {}),
  };
}

inside.get('/', handle(async (req) => ({
  company: await fullCompany(req.seat),
  me: { ...(await person(req.seat.member)), email: req.seat.member.email, phone: req.seat.member.phone, choice: req.seat.member.presence, hours: req.seat.member.hours },
})));

inside.patch('/', handle(async (req) => {
  const { seat } = req;
  seat.needAdmin();
  const b = req.body || {};
  const set = readCompany(b, ['name', 'industry', 'size', 'email', 'phone', 'website', 'address', 'about']);
  if (set.name === '') throw bad(400, 'Enter the company name');
  const p = b.policy && typeof b.policy === 'object' ? b.policy : {};
  const changed = [];
  for (const k of ['restrict', 'memberTeams', 'recording']) {
    if (typeof p[k] !== 'boolean') continue;
    set[`policy.${k}`] = p[k];
    changed.push(`${k}: ${p[k] ? 'on' : 'off'}`);
  }
  if (Number.isInteger(p.retentionDays) && (p.retentionDays === 0 || (p.retentionDays >= 30 && p.retentionDays <= 3650))) {
    set['policy.retentionDays'] = p.retentionDays;
    changed.push(`keep messages: ${p.retentionDays || 'always'}`);
  }
  if (b.logo) {
    const key = str(b.logo, 200);
    if (!key.startsWith(`work/${seat.cid}/brand/`) || (await sizeOf(key)) < 1) throw bad(400, 'Add the logo again');
    set.logoKey = key;
    if (seat.company.logoKey) void dropKeys([seat.company.logoKey]);
  }
  await Company.updateOne({ _id: seat.cid }, { $set: set });
  await seat.log(changed.length ? 'Changed the rules' : 'Changed the company profile', changed.join(', '));
  if (changed.length) {
    const people = (await Member.find({ companyId: seat.cid, active: true }).select('userId').lean()).map((m) => m.userId);
    emitToUsers(people, { t: 'work.company', companyId: seat.cid });
  }
  return { company: await fullCompany(await Seat.find(seat.cid, seat.uid)) };
}));

/** Link to upload a logo or a work profile photo. */
inside.post('/picture', handle(async (req) => {
  const logo = req.body?.for === 'logo';
  if (logo) req.seat.needAdmin();
  const size = req.body?.size;
  if (!Number.isInteger(size) || size < 1 || size > 8 * 1024 * 1024) throw bad(413, 'Pictures can be up to 8 MB');
  const key = keyFor(req.seat.cid, { space: logo ? 'brand' : 'people', userId: req.seat.uid, name: 'picture.jpg' });
  return { key, url: await putLink(key, size) };
}));

inside.patch('/me', handle(async (req) => {
  const { seat } = req;
  const b = req.body || {};
  const set = {};
  if (b.name !== undefined) {
    set.name = clean(b.name, 60);
    if (!set.name) throw bad(400, 'Enter your name');
    set.nameKey = keyOfName(set.name);
  }
  if (b.email !== undefined) set.email = clean(b.email, 120);
  // The company decides titles, except for the people who run it.
  if (seat.isAdmin) for (const k of ['title', 'department']) if (b[k] !== undefined) set[k] = clean(b[k], 60);
  if (['available', 'busy', 'dnd', 'away'].includes(b.presence)) set.presence = b.presence;
  if (b.status !== undefined) set.status = b.status ? { emoji: clean(b.status.emoji, 8), text: clean(b.status.text, 80), until: when(b.status.until) || undefined } : {};
  if (b.hours && typeof b.hours === 'object') {
    const n = (v, max, or) => (Number.isInteger(v) && v >= 0 && v <= max ? v : or);
    const days = (Array.isArray(b.hours.days) ? b.hours.days : []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
    set.hours = { on: b.hours.on === true, from: n(b.hours.from, 1439, 540), to: n(b.hours.to, 1439, 1080), days, offset: Number.isInteger(b.hours.offset) && Math.abs(b.hours.offset) <= 840 ? b.hours.offset : 330 };
  }
  if (b.avatar) {
    const key = str(b.avatar, 200);
    if (!key.startsWith(`work/${seat.cid}/people/${seat.uid}/`) || (await sizeOf(key)) < 1) throw bad(400, 'Add the photo again');
    set.avatarKey = key;
    if (seat.member.avatarKey) void dropKeys([seat.member.avatarKey]);
  }
  await Member.updateOne({ _id: seat.member._id }, { $set: set });
  const m = await Member.findById(seat.member._id).lean();
  return { me: { ...(await person(m)), email: m.email, phone: m.phone, choice: m.presence, hours: m.hours } };
}));

// ---------------------------------------------------------------- people

inside.get('/people', handle(async (req) => {
  const { seat } = req;
  if (req.query.ids) return { people: await Promise.all((await seat.colleagues(str(req.query.ids, 8000).split(',').slice(0, 200))).map(person)) };
  const q = keyOfName(str(req.query.q, 60).trim());
  const filter = { companyId: seat.cid, active: true };
  if (seat.isGuest) filter.userId = { $in: await seat.seenByGuest() };
  if (q) filter.$or = [{ nameKey: { $regex: `(^| )${likeSafe(q)}` } }, { title: { $regex: likeSafe(q), $options: 'i' } }, { department: { $regex: likeSafe(q), $options: 'i' } }];
  const after = keyOfName(str(req.query.after, 60));
  if (after) filter.nameKey = { $gt: after };
  const rows = await Member.find(filter).sort({ nameKey: 1 }).limit(60).lean();
  return { people: await Promise.all(rows.map(async (m) => ({ ...(await person(m)), ...(seat.isAdmin ? { phone: m.phone } : {}) }))), next: rows.length === 60 ? rows.at(-1).nameKey : null };
}));

inside.get('/people/:id', handle(async (req) => {
  const [m] = await req.seat.colleagues([str(req.params.id)]);
  if (!m) throw missing();
  return { person: { ...(await person(m)), email: m.email, ...(req.seat.isAdmin ? { phone: m.phone } : {}), hours: m.hours?.on ? m.hours : null } };
}));

inside.patch('/people/:id', handle(async (req) => {
  const { seat } = req;
  seat.needAdmin();
  const m = await Member.findOne({ _id: `${seat.cid}:${str(req.params.id)}`, active: true }).lean();
  if (!m) throw missing();
  const set = {};
  for (const k of ['title', 'department']) if (req.body?.[k] !== undefined) set[k] = clean(req.body[k], 60);
  if (req.body?.name) Object.assign(set, { name: clean(req.body.name, 60), nameKey: keyOfName(clean(req.body.name, 60)) });
  const role = req.body?.role;
  if (role !== undefined && role !== m.role) {
    if (!['admin', 'member', 'guest'].includes(role)) throw bad(400, 'Unknown role');
    if (m.role === 'owner') throw denied('Pass on the ownership first');
    if ((m.role === 'admin' || role === 'admin') && seat.member.role !== 'owner') throw denied('Only the owner can add or remove admins');
    set.role = role;
  }
  await Member.updateOne({ _id: m._id }, { $set: set });
  await seat.log(set.role ? `Made ${m.name} ${set.role}` : `Changed the details of ${m.name}`);
  emitToUsers([m.userId], { t: 'work.company', companyId: seat.cid });
}));

inside.delete('/people/:id', handle(async (req) => {
  const { seat } = req;
  const id = str(req.params.id);
  if (id === seat.uid) {
    if (seat.member.role === 'owner') throw denied('Pass on the ownership before you leave');
  } else {
    seat.needAdmin();
    const m = await Member.findById(`${seat.cid}:${id}`).lean();
    if (m?.role === 'admin' && seat.member.role !== 'owner') throw denied('Only the owner can remove an admin');
  }
  const was = await removeMember(seat.cid, id);
  usesChanged([id]);
  noteActivity('work', id, id === seat.uid ? 'Left a company' : 'Was removed from a company', seat.company.name);
  await seat.log(id === seat.uid ? 'Left the company' : `Removed ${was.name}`);
}));

inside.post('/owner', handle(async (req) => {
  const { seat } = req;
  if (seat.member.role !== 'owner') throw denied('Only the owner can do this');
  const pin = await tryPin(seat.uid, str(req.body?.pin));
  if (!pin.ok) throw bad(401, 'Wrong PIN');
  const next = await Member.findOneAndUpdate({ _id: `${seat.cid}:${str(req.body?.to)}`, active: true, role: { $in: ['admin', 'member'] } }, { $set: { role: 'owner' } }).lean();
  if (!next) throw missing();
  await Company.updateOne({ _id: seat.cid }, { $set: { ownerId: next.userId } });
  await Member.updateOne({ _id: seat.member._id }, { $set: { role: 'admin' } });
  await seat.log(`Passed the ownership to ${next.name}`);
  emitToUsers([next.userId], { t: 'work.company', companyId: seat.cid });
}));

// ---------------------------------------------------------------- invites

inside.get('/invites', handle(async (req) => {
  req.seat.needAdmin();
  const rows = await Invite.find({ companyId: req.seat.cid }).sort({ createdAt: -1 }).limit(500).lean();
  return { invites: rows.map((i) => ({ phone: i.phone, name: i.name, title: i.title, department: i.department, role: i.role, createdAt: i.createdAt })) };
}));

inside.post('/invites', handle(async (req) => {
  const { seat } = req;
  seat.needAdmin();
  const code = str(req.body?.countryCode).replace(/\D/g, '') || String(req.user.countryCode).replace(/\D/g, '');
  const list = Array.isArray(req.body?.people) ? req.body.people.slice(0, 500) : [];
  const out = { sent: 0, here: 0, wrong: [] };
  const fresh = [];
  for (const p of list) {
    const raw = str(p?.phone, 30).trim();
    const digits = raw.replace(/\D/g, '').replace(/^0+/, '');
    // Numbers without a country code get the one of the company's admin.
    const phone = raw.startsWith('+') || digits.length > 10 ? digits : `${code}${digits}`;
    if (digits.length < 8 || phone.length > 15) {
      out.wrong.push(raw);
      continue;
    }
    if (await Member.exists({ companyId: seat.cid, phone, active: true })) {
      out.here += 1;
      continue;
    }
    const role = ['admin', 'member', 'guest'].includes(p.role) && (p.role !== 'admin' || seat.member.role === 'owner') ? p.role : 'member';
    fresh.push({ _id: `${seat.cid}:${phone}`, companyId: seat.cid, phone, name: clean(p.name, 60), title: clean(p.title, 60), department: clean(p.department, 60), role, by: seat.uid });
  }
  if (seat.company.members + (await Invite.countDocuments({ companyId: seat.cid })) + fresh.length > seat.company.maxMembers + 200) throw bad(409, `Your company can have up to ${seat.company.maxMembers} people`);
  if (fresh.length) {
    await Invite.bulkWrite(fresh.map(({ _id, ...set }) => ({ updateOne: { filter: { _id }, update: { $set: set }, upsert: true } })));
    out.sent = fresh.length;
    await seat.log(`Invited ${fresh.length} ${fresh.length === 1 ? 'person' : 'people'}`);
    const want = new Set(fresh.map((f) => f.phone));
    const users = (await User.find({ phone: { $in: [...want].flatMap((d) => [d, d.slice(-10)]) } }).select('phone countryCode').lean()).filter((u) => want.has(digitsOf(u))).map((u) => String(u._id));
    emitToUsers(users, { t: 'work.invite', companyId: seat.cid, name: seat.company.name });
    void notifyWorkPush(users, { title: seat.company.name, body: 'You are invited to join on ZupLine Work', companyId: seat.cid }).catch(() => {});
  }
  return out;
}));

inside.delete('/invites/:phone', handle(async (req) => {
  req.seat.needAdmin();
  await Invite.deleteOne({ _id: `${req.seat.cid}:${str(req.params.phone).replace(/\D/g, '')}` });
}));

inside.get('/log', handle(async (req) => {
  req.seat.needAdmin();
  const rows = await Audit.find({ companyId: req.seat.cid, ...before(req) }).sort({ _id: -1 }).limit(50).lean();
  return { items: rows.map((r) => ({ id: r._id, name: r.name, what: r.what, detail: r.detail, at: r.createdAt })), next: rows.length === 50 ? rows.at(-1)._id : null };
}));

inside.use(roomRoutes);
inside.use(fileRoutes);
inside.use(meetingRoutes);

router.use(answerErrors);
export default router;
