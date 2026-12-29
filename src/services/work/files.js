import crypto from 'crypto';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../config/env.js';
import { Company, WorkFile } from '../../models/Work.js';
import { deleteMediaKeys, s3 } from '../media/s3.js';
import { bad } from './errors.js';

/**
 * Where Work files live in S3:
 *
 *   work/<company>/registration/                 papers sent when registering
 *   work/<company>/brand/                        logo
 *   work/<company>/people/<user>/                work profile photos
 *   work/<company>/library/<type>/<year-month>/  company files
 *   work/<company>/mine/<user>/<type>/<year-month>/
 *   work/<company>/rooms/<room>/<type>/<year-month>/
 *   work/<company>/meetings/<meeting>/recordings/
 *
 * <type> is images, videos, audio, documents, spreadsheets, presentations, designs, code,
 * archives or other. Names are random: the real file name is only in the database.
 */
const Bucket = env.aws.bucket;
export const MAX_FILE = 2 * 1024 ** 3;
const LINK_SECS = 15 * 60;
const PICTURE_SECS = 2 * 3600;
const ROUND_MS = 3_600_000;

const TYPES = [
  ['images', /^(jpe?g|png|gif|webp|heic|heif|bmp|svg|tiff?)$/],
  ['videos', /^(mp4|mov|m4v|webm|mkv|avi|3gp)$/],
  ['audio', /^(mp3|m4a|aac|wav|ogg|opus|flac)$/],
  ['spreadsheets', /^(xlsx?|csv|ods|numbers|tsv)$/],
  ['presentations', /^(pptx?|odp|key)$/],
  ['documents', /^(pdf|docx?|odt|rtf|txt|md|pages|epub)$/],
  ['designs', /^(fig|sketch|psd|ai|xd|eps|indd|dwg|dxf)$/],
  ['code', /^(js|ts|jsx|tsx|dart|java|kt|py|rb|go|rs|c|cpp|h|cs|php|swift|sql|json|xml|ya?ml|html|css|sh|ipynb)$/],
  ['archives', /^(zip|rar|7z|tar|gz|bz2|apk|dmg|iso)$/],
];
export const FILE_TYPES = [...TYPES.map(([t]) => t), 'other'];
const extOf = (name) => (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] || '').toLowerCase();
export const typeOf = (name) => TYPES.find(([, re]) => re.test(extOf(name)))?.[0] || 'other';

const safe = (part) => String(part).replace(/[^A-Za-z0-9_-]/g, '-');
const month = () => new Date().toISOString().slice(0, 7);
const random = () => crypto.randomBytes(16).toString('hex');

export function keyFor(companyId, { space, roomId, userId, type, name = '' }) {
  const ext = extOf(name);
  const file = `${random()}${ext ? `.${ext}` : ''}`;
  const root = `work/${safe(companyId)}`;
  switch (space) {
    case 'registration':
    case 'brand':
      return `${root}/${space}/${file}`;
    case 'people':
      return `${root}/people/${safe(userId)}/${file}`;
    case 'library':
      return `${root}/library/${type}/${month()}/${file}`;
    case 'mine':
      return `${root}/mine/${safe(userId)}/${type}/${month()}/${file}`;
    default:
      return `${root}/rooms/${safe(roomId)}/${type}/${month()}/${file}`;
  }
}

/** The size is signed into the link, so a phone cannot send more than it announced. */
export const putLink = (Key, size) =>
  getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket, Key, ContentLength: size, ContentType: 'application/octet-stream' }),
    { expiresIn: 3600, signableHeaders: new Set(['content-length', 'content-type', 'host']) },
  );

const named = (disposition, name) =>
  `${disposition}; filename="${name.replace(/[^\x20-\x7E]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

/** Opens for 15 minutes. Web pages and drawings are never shown as a page, only downloaded. */
export function openLink(file, key = file.key) {
  const shown = ['images', 'videos', 'audio'].includes(file.type) && !/\.svg$/i.test(file.name);
  const mime = shown || file.mime === 'application/pdf' ? file.mime || undefined : 'application/octet-stream';
  return getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket, Key: key, ResponseContentType: mime, ResponseContentDisposition: named(shown || mime === 'application/pdf' ? 'inline' : 'attachment', file.name) }),
    { expiresIn: LINK_SECS },
  );
}

/** Pictures of people and logos: the link stays the same within an hour, so phones can keep them. */
export function pictureLink(key) {
  if (!key) return null;
  const signingDate = new Date(Math.floor(Date.now() / ROUND_MS) * ROUND_MS);
  return getSignedUrl(s3, new GetObjectCommand({ Bucket, Key: key }), { expiresIn: PICTURE_SECS, signingDate });
}

export async function sizeOf(key) {
  try {
    return (await s3.send(new HeadObjectCommand({ Bucket, Key: key }))).ContentLength || 0;
  } catch {
    return -1;
  }
}

export const dropKeys = (keys) =>
  deleteMediaKeys(keys).catch((err) => console.error('[work] file delete failed', err.message));

/** Counts the space first and gives it back if the company has no room left. */
export async function takeStorage(companyId, bytes) {
  const row = await Company.updateOne(
    { _id: companyId, $expr: { $lte: [{ $add: ['$storage', bytes] }, '$maxStorage'] } },
    { $inc: { storage: bytes } },
  );
  if (!row.modifiedCount && bytes > 0) throw bad(413, 'Your company has used all its storage');
}
export const giveStorage = (companyId, bytes) => Company.updateOne({ _id: companyId }, { $inc: { storage: -bytes } });

export async function removeFiles(files) {
  if (!files.length) return;
  const gone = [];
  for (const f of files) {
    if ((await WorkFile.deleteOne({ _id: f._id })).deletedCount) gone.push(f);
  }
  const bytes = new Map();
  for (const f of gone) {
    const n = f.size + (f.versions || []).reduce((a, v) => a + (v.size || 0), 0);
    bytes.set(f.companyId, (bytes.get(f.companyId) || 0) + n);
  }
  for (const [companyId, n] of bytes) await giveStorage(companyId, n);
  await dropKeys(gone.flatMap((f) => [f.key, ...(f.versions || []).map((v) => v.key)]));
}

/** Uploads that were announced but never finished are cleared after a day. */
export async function sweepUploads() {
  const old = await WorkFile.find({ state: 'waiting', createdAt: { $lt: new Date(Date.now() - 86_400_000) } }).limit(500).lean();
  await removeFiles(old);
}

export async function fileView(f) {
  return {
    id: f._id, name: f.name, mime: f.mime, type: f.type, size: f.size, by: f.by, ms: f.ms || 0,
    space: f.space, roomId: f.roomId, folderId: f.folderId, createdAt: f.createdAt, versions: (f.versions || []).length,
    thumb: f.type === 'images' && f.size < 30 * 1024 * 1024 ? await pictureLink(f.key) : null,
  };
}
