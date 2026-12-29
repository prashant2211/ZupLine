import { Router } from 'express';
import { Folder, WorkFile } from '../models/Work.js';
import { newId } from '../services/social/posts.js';
import { peopleMap } from '../services/work/access.js';
import { bad, before, clean, denied, handle, likeSafe, missing, str } from '../services/work/errors.js';
import { dropKeys, FILE_TYPES, fileView, keyFor, MAX_FILE, openLink, putLink, removeFiles, sizeOf, takeStorage, giveStorage, typeOf } from '../services/work/files.js';
import { openFile } from '../services/work/messages.js';

const router = Router({ mergeParams: true });
const SPACES = ['room', 'library', 'mine'];

/** Where something is kept, and whether this person may add and change things there. */
async function place(seat, q) {
  const space = SPACES.includes(q.space) ? q.space : 'mine';
  if (space === 'room') {
    const { room, leads } = await seat.room(str(q.roomId));
    return { space, roomId: room._id, write: !room.archived && (!room.leadsOnly || leads), leads };
  }
  if (space === 'library') {
    seat.needStaff();
    return { space, roomId: null, write: seat.isAdmin, leads: seat.isAdmin };
  }
  return { space, roomId: null, write: true, leads: true };
}
const needWrite = (p) => {
  if (!p.write) throw denied(p.space === 'library' ? 'Only company admins can change company files' : 'You cannot add files here');
};
const scope = (seat, p) => ({ companyId: seat.cid, space: p.space, roomId: p.roomId, ...(p.space === 'mine' ? { by: seat.uid } : {}) });

async function folderIn(seat, p, id) {
  if (!id) return null;
  const f = await Folder.findOne({ _id: id, ...scope(seat, p) }).lean();
  if (!f) throw missing();
  return f._id;
}

router.get('/files', handle(async (req) => {
  const { seat } = req;
  const p = await place(seat, req.query);
  const filter = { ...scope(seat, p), state: 'ready', ...before(req) };
  const q = str(req.query.q, 60).trim().toLowerCase();
  const type = FILE_TYPES.includes(req.query.type) || req.query.type === 'recordings' ? req.query.type : '';
  if (q) filter.nameKey = { $regex: likeSafe(q) };
  if (type) filter.type = type;
  const folderId = await folderIn(seat, p, str(req.query.folder));
  if (!q && !type) filter.folderId = folderId;
  const [rows, folders] = await Promise.all([
    WorkFile.find(filter).sort({ _id: -1 }).limit(50).lean(),
    q || type || req.query.before ? [] : Folder.find({ ...scope(seat, p), parentId: folderId }).sort({ name: 1 }).limit(500).lean(),
  ]);
  return {
    files: await Promise.all(rows.map(fileView)), folders: folders.map((f) => ({ id: f._id, name: f.name, by: f.by })), write: p.write,
    people: await peopleMap(seat.cid, rows.map((f) => f.by)), next: rows.length === 50 ? rows.at(-1)._id : null,
  };
}));

const readSize = (n) => {
  if (!Number.isInteger(n) || n < 1) throw bad(400, 'This file is empty');
  if (n > MAX_FILE) throw bad(413, 'Files can be up to 2 GB');
  return n;
};

/** Step one: the phone announces a file and gets a link to send it straight to S3. */
router.post('/files', handle(async (req) => {
  const { seat } = req;
  const b = req.body || {};
  const p = await place(seat, b);
  needWrite(p);
  const name = clean(b.name, 160).replace(/[/\\]/g, '-');
  if (!name) throw bad(400, 'This file has no name');
  const size = readSize(b.size);
  const type = typeOf(name);
  const folderId = await folderIn(seat, p, str(b.folder));
  await takeStorage(seat.cid, size);
  const key = keyFor(seat.cid, { space: p.space, roomId: p.roomId, userId: seat.uid, type, name });
  const _id = newId();
  await WorkFile.create({
    _id, companyId: seat.cid, space: p.space, roomId: p.roomId, folderId, name, nameKey: name.toLowerCase(), mime: clean(b.mime, 100), type, size, key, by: seat.uid,
    ms: Number.isInteger(b.ms) && b.ms > 0 ? b.ms : undefined,
  });
  return { id: _id, url: await putLink(key, size) };
}));

/** Step two: it is really there and has the announced size. */
router.post('/files/:id/done', handle(async (req) => {
  const { seat } = req;
  const f = await WorkFile.findOne({ _id: str(req.params.id), companyId: seat.cid, by: seat.uid }).lean();
  if (!f) throw missing();
  if (f.state === 'waiting') {
    if ((await sizeOf(f.key)) !== f.size) throw bad(409, 'The file did not arrive. Send it again');
    await WorkFile.updateOne({ _id: f._id }, { $set: { state: 'ready' } });
  }
  return { file: await fileView({ ...f, state: 'ready' }) };
}));

const fileOf = async (req) => openFile(req.seat, await WorkFile.findOne({ _id: str(req.params.id), state: 'ready' }).lean());

router.get('/files/:id/link', handle(async (req) => {
  const f = await fileOf(req);
  const n = Number(req.query.version);
  const old = Number.isInteger(n) && req.query.version !== undefined ? f.versions?.[n] : null;
  return { url: await openLink(f, old?.key || f.key), restrict: req.seat.company.policy?.restrict !== false };
}));

async function mayChange(req, f) {
  if (f.by === req.seat.uid) return;
  const p = await place(req.seat, f);
  if (!p.leads) throw denied('Only the person who added it can change it');
}

router.patch('/files/:id', handle(async (req) => {
  const f = await fileOf(req);
  await mayChange(req, f);
  const set = {};
  if (req.body?.name !== undefined) {
    const name = clean(req.body.name, 160).replace(/[/\\]/g, '-');
    if (!name) throw bad(400, 'Enter a name');
    Object.assign(set, { name, nameKey: name.toLowerCase() });
  }
  if (req.body?.folder !== undefined) set.folderId = await folderIn(req.seat, f, str(req.body.folder));
  await WorkFile.updateOne({ _id: f._id }, { $set: set });
  return { file: await fileView({ ...f, ...set }) };
}));

router.delete('/files/:id', handle(async (req) => {
  const f = await fileOf(req);
  await mayChange(req, f);
  if (f.space === 'library') await req.seat.log(`Deleted the company file ${f.name}`);
  await removeFiles([f]);
}));

/** A newer copy of the same document. The older ones stay and can be opened. */
router.post('/files/:id/versions', handle(async (req) => {
  const f = await fileOf(req);
  needWrite(await place(req.seat, f));
  const size = readSize(req.body?.size);
  const key = keyFor(req.seat.cid, { space: f.space, roomId: f.roomId, userId: f.by, type: f.type, name: f.name });
  return { key, url: await putLink(key, size) };
}));
router.put('/files/:id/versions', handle(async (req) => {
  const { seat } = req;
  const f = await fileOf(req);
  needWrite(await place(seat, f));
  const key = str(req.body?.key, 300);
  const folder = f.key.slice(0, f.key.indexOf(`/${f.type}/`) + 1);
  if (!folder || !key.startsWith(folder) || key === f.key || f.versions?.some((v) => v.key === key) || (await WorkFile.exists({ key }))) throw bad(400, 'Send the file again');
  const size = await sizeOf(key);
  if (size < 1) throw bad(409, 'The file did not arrive. Send it again');
  await takeStorage(seat.cid, size).catch(async (err) => {
    await dropKeys([key]);
    throw err;
  });
  const versions = [...(f.versions || []), { key: f.key, size: f.size, by: f.by, at: new Date() }];
  const extra = versions.splice(0, Math.max(0, versions.length - 20));
  const done = await WorkFile.updateOne({ _id: f._id, key: f.key }, { $set: { key, size, versions } });
  if (!done.modifiedCount) {
    await giveStorage(seat.cid, size);
    await dropKeys([key]);
    throw bad(409, 'Someone else just changed this file. Look at it and try again');
  }
  if (extra.length) {
    await giveStorage(seat.cid, extra.reduce((n, v) => n + v.size, 0));
    await dropKeys(extra.map((v) => v.key));
  }
  return { file: await fileView({ ...f, key, size, versions }) };
}));
router.get('/files/:id/versions', handle(async (req) => {
  const f = await fileOf(req);
  return { versions: (f.versions || []).map((v, n) => ({ n, size: v.size, at: v.at, by: v.by })).reverse(), people: await peopleMap(req.seat.cid, (f.versions || []).map((v) => v.by)) };
}));

// ---------------------------------------------------------------- folders

router.post('/folders', handle(async (req) => {
  const { seat } = req;
  const p = await place(seat, req.body || {});
  needWrite(p);
  const name = clean(req.body?.name, 60).replace(/[/\\]/g, '-');
  if (!name) throw bad(400, 'Enter a folder name');
  const parentId = await folderIn(seat, p, str(req.body?.parent));
  if (await Folder.exists({ ...scope(seat, p), parentId, name })) throw bad(409, 'There is already a folder with that name');
  if ((await Folder.countDocuments(scope(seat, p))) >= 2000) throw bad(409, 'There are too many folders here');
  const f = await Folder.create({ _id: newId(), companyId: seat.cid, space: p.space, roomId: p.roomId, parentId, name, by: seat.uid });
  return { folder: { id: f._id, name, by: seat.uid } };
}));

router.delete('/folders/:id', handle(async (req) => {
  const { seat } = req;
  const f = await Folder.findOne({ _id: str(req.params.id), companyId: seat.cid }).lean();
  if (!f || (f.space === 'mine' && f.by !== seat.uid)) throw missing();
  const p = await place(seat, f);
  if (f.by !== seat.uid && !p.leads) throw denied('Only the person who made it can delete it');
  if ((await WorkFile.exists({ folderId: f._id })) || (await Folder.exists({ parentId: f._id }))) throw bad(409, 'The folder is not empty');
  await Folder.deleteOne({ _id: f._id });
}));

export default router;
