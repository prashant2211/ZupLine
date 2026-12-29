import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { pipeline } from 'stream/promises';
import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { env } from '../../config/env.js';
import { deleteMediaKeys, s3 } from '../media/s3.js';

/**
 * Nothing a phone uploads is ever shown as it came. Photos and videos are rebuilt here, which
 * drops location and camera data and refuses files that are not really a photo or a video.
 */
export const MAX_BYTES = { image: 25 * 1024 * 1024, video: 300 * 1024 * 1024 };
export const MAX_VIDEO_MS = 90_000;
const Bucket = env.aws.bucket;
const LINK_SECS = 2 * 3600;
const ROUND_MS = 3_600_000;

sharp.cache(false);
sharp.concurrency(1);

const newKey = (folder, sid) => `social/${folder}/${sid}/${crypto.randomBytes(16).toString('hex')}`;
export const ownsUpload = (key, sid) => new RegExp(`^social/raw/${sid}/[0-9a-f]{32}$`).test(String(key));

/** The size is signed into the link, so a phone cannot upload more than it announced. */
export async function uploadLink(sid, type, size) {
  const key = newKey('raw', sid);
  const url = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket, Key: key, ContentLength: size, ContentType: 'application/octet-stream' }),
    { expiresIn: 3600, signableHeaders: new Set(['content-length', 'content-type', 'host']) },
  );
  return { key, url };
}

/** A link that stops working by itself. It stays the same within an hour, so phones can cache. */
export function mediaLink(key) {
  if (!key) return null;
  const signingDate = new Date(Math.floor(Date.now() / ROUND_MS) * ROUND_MS);
  return getSignedUrl(s3, new GetObjectCommand({ Bucket, Key: key }), { expiresIn: LINK_SECS, signingDate });
}

const put = (Key, Body, ContentType) =>
  s3.send(new PutObjectCommand({ Bucket, Key, Body, ContentType, CacheControl: 'private, max-age=7200', ServerSideEncryption: 'AES256' }));

async function download(key, type, file) {
  const head = await s3.send(new HeadObjectCommand({ Bucket, Key: key }));
  if (!head.ContentLength || head.ContentLength > MAX_BYTES[type]) throw new Error('File is too large');
  const res = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
  await pipeline(res.Body, fs.createWriteStream(file));
}

async function photo(file, width, quality = 82) {
  const { data, info } = await sharp(file, { limitInputPixels: 80_000_000, failOn: 'error' })
    .rotate()
    .resize({ width, height: Math.round(width * 1.8), fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

function ffmpeg(args, timeout = 10 * 60_000) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, ['-hide_banner', '-nostdin', '-y', ...args], { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, _out, log) =>
      err ? reject(new Error(String(log).trim().split('\n').pop() || err.message)) : resolve(String(log)),
    );
  });
}

async function isMp4(file) {
  const f = await fs.promises.open(file);
  try {
    const { buffer } = await f.read(Buffer.alloc(12), 0, 12, 0);
    return buffer.toString('latin1', 4, 8) === 'ftyp';
  } finally {
    await f.close();
  }
}

async function cleanVideo(dir, file, sid, edit) {
  if (!(await isMp4(file))) throw new Error('This is not a supported video');
  const out = path.join(dir, 'out.mp4');
  const still = path.join(dir, 'still.png');
  const start = Math.max(0, Number(edit.startMs) || 0);
  const wanted = Number(edit.endMs) > start ? Number(edit.endMs) - start : MAX_VIDEO_MS;
  const length = Math.min(MAX_VIDEO_MS, Math.max(500, wanted));
  // Only this local file may be read, whatever the video asks for.
  const input = ['-protocol_whitelist', 'file', '-f', 'mp4', '-ss', String(start / 1000), '-i', file];
  await ffmpeg([
    ...input, '-t', String(length / 1000), '-map', '0:v:0', ...(edit.mute ? ['-an'] : ['-map', '0:a:0?']),
    '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', "scale='if(gt(iw,ih),-2,min(720,trunc(iw/2)*2))':'if(gt(iw,ih),min(720,trunc(ih/2)*2),-2)',fps=30",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-maxrate', '2500k', '-bufsize', '5000k', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', '-threads', '2', out,
  ]);
  const cover = Math.min(Math.max(0, (Number(edit.coverMs) || start) - start), Math.max(0, length - 200));
  const shot = (at) => ffmpeg(['-ss', String(at / 1000), '-i', out, '-frames:v', '1', still], 60_000);
  await shot(cover);
  if (!fs.existsSync(still)) await shot(0);
  const info = await ffmpeg(['-i', out, '-f', 'null', '-c', 'copy', '-'], 60_000);
  const [, h, m, s] = info.match(/Duration: (\d+):(\d+):([\d.]+)/) || [0, 0, 0, 0];
  const thumb = await photo(still, 720);
  const keys = { key: `${newKey('media', sid)}.mp4`, thumb: `${newKey('media', sid)}.jpg` };
  await put(keys.thumb, thumb.data, 'image/jpeg');
  await put(keys.key, await fs.promises.readFile(out), 'video/mp4');
  return { type: 'video', ...keys, w: thumb.w, h: thumb.h, ms: Math.round((h * 3600 + m * 60 + Number(s)) * 1000) };
}

async function inTemp(work) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'zl-social-'));
  try {
    return await work(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export function cleanMedia(raw, sid) {
  return inTemp(async (dir) => {
    const file = path.join(dir, 'in');
    await download(raw.key, raw.type, file);
    if (raw.type === 'video') return cleanVideo(dir, file, sid, raw);
    const [full, small] = [await photo(file, 1440), await photo(file, 480, 74)];
    const keys = { key: `${newKey('media', sid)}.jpg`, thumb: `${newKey('media', sid)}.jpg` };
    await put(keys.key, full.data, 'image/jpeg');
    await put(keys.thumb, small.data, 'image/jpeg');
    return { type: 'image', ...keys, w: full.w, h: full.h };
  });
}

export function cleanAvatar(key, sid) {
  return inTemp(async (dir) => {
    const file = path.join(dir, 'in');
    await download(key, 'image', file);
    const data = await sharp(file, { limitInputPixels: 80_000_000 }).rotate().resize(400, 400, { fit: 'cover' }).jpeg({ quality: 84 }).toBuffer();
    const out = `${newKey('avatar', sid)}.jpg`;
    await put(out, data, 'image/jpeg');
    return out;
  });
}

export const dropMedia = (keys) =>
  deleteMediaKeys(keys).catch((err) => console.error('[social] media delete failed', err.message));

/** Uploads that were never posted are removed after a day. */
export async function sweepUploads() {
  let ContinuationToken;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: 'social/raw/', ContinuationToken }));
    const old = (page.Contents || []).filter((o) => Date.now() - o.LastModified > 86_400_000).map((o) => o.Key);
    if (old.length) await dropMedia(old);
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
}
