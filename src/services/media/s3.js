import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../config/env.js';
import { encryptAesGcm, decryptAesGcm, keyFromSecret, sha256 } from '../encryption/cryptoService.js';
import { getSnowflake } from '../ids/snowflake.js';

const FOLDERS = {
  audio: 'audio/',
  documents: 'documents/',
  document: 'documents/',
  images: 'images/',
  memes: 'meams/',
  profile: 'profile/',
  status: 'status/',
  video: 'video/',
};

const region = env.aws.region;
// Region only — a hand-set endpoint makes the SDK talk to the wrong host and
// S3 answers "location constraint is incompatible" for the ap-south-2 bucket.
const s3 = new S3Client({
  region,
  followRegionRedirects: true,
  credentials: {
    accessKeyId: env.aws.accessKeyId,
    secretAccessKey: env.aws.secretAccessKey,
  },
});

/** Server-side envelope key for at-rest encryption of media blobs (E2E ciphertext stays opaque). */
const atRestKey = keyFromSecret(env.jwtSecret, 'lets-talk-s3-at-rest');

export function mediaFolder(type) {
  return FOLDERS[type] || FOLDERS.images;
}

export async function uploadEncryptedMedia({
  type,
  buffer,
  contentType,
  userId,
  alreadyEncrypted = true,
  metadata = {},
}) {
  const id = getSnowflake(env).nextId();
  const folder = mediaFolder(type);
  const key = `${folder}${userId}/${id}`;

  // Always wrap with AES-256-GCM at rest — even if client already E2E-encrypted.
  const wrapped = encryptAesGcm(buffer, atRestKey);

  await s3.send(
    new PutObjectCommand({
      Bucket: env.aws.bucket,
      Key: key,
      Body: Buffer.from(wrapped, 'base64'),
      ContentType: 'application/octet-stream',
      Metadata: {
        'x-original-content-type': String(contentType || 'application/octet-stream').slice(0, 120),
        'x-user-id': String(userId),
        'x-e2e': alreadyEncrypted ? '1' : '0',
        'x-sha256': sha256(buffer),
        ...Object.fromEntries(
          Object.entries(metadata)
            .filter(([, v]) => v != null && String(v).trim() !== '')
            .map(([k, v]) => [String(k).replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase(), String(v).slice(0, 200)]),
        ),
      },
      ServerSideEncryption: 'AES256',
    }),
  );

  return { key, id, contentType, folder };
}

export async function getEncryptedMediaBuffer(key) {
  const res = await s3.send(
    new GetObjectCommand({
      Bucket: env.aws.bucket,
      Key: key,
    }),
  );
  const chunks = [];
  for await (const chunk of res.Body) chunks.push(chunk);
  const wrapped = Buffer.concat(chunks).toString('base64');
  const plaintext = decryptAesGcm(wrapped, atRestKey);
  return {
    buffer: plaintext,
    contentType: res.Metadata?.['x-original-content-type'] || 'application/octet-stream',
    metadata: res.Metadata || {},
  };
}

export async function getPresignedGetUrl(key, expiresIn = 300) {
  // Presigned URLs point at encrypted blobs — client decrypts with session/E2E keys via API proxy preferably.
  return getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: env.aws.bucket, Key: key }),
    { expiresIn },
  );
}

export async function deleteMedia(key) {
  const res = await s3.send(new DeleteObjectCommand({ Bucket: env.aws.bucket, Key: key }));
  return res.$metadata?.httpStatusCode || 0;
}

export async function deleteMediaKeys(keys) {
  const unique = [...new Set((keys || []).filter(Boolean))];
  for (let i = 0; i < unique.length; i += 1000) {
    const chunk = unique.slice(i, i + 1000);
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: env.aws.bucket,
        Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
      }),
    );
  }
  return unique.length;
}

/** Every object key under prefix, excluding the prefix placeholder itself. */
export async function listKeys(prefix) {
  const keys = [];
  let token;
  do {
    const page = await s3.send(new ListObjectsV2Command({
      Bucket: env.aws.bucket,
      Prefix: prefix,
      ContinuationToken: token,
    }));
    for (const obj of page.Contents || []) {
      if (obj.Key && obj.Key !== prefix) keys.push(obj.Key);
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

const PART_SIZE = 16 * 1024 * 1024;
const PRESIGN_SECS = 6 * 60 * 60;

function directMeta(userId, contentType) {
  return {
    'x-original-content-type': String(contentType || 'application/octet-stream').slice(0, 120),
    'x-user-id': String(userId),
    'x-e2e': '1',
    'x-direct': '1',
    'x-server-wrap': '0',
  };
}

export function newMediaObject(type, userId) {
  const id = getSnowflake(env).nextId();
  const folder = mediaFolder(type);
  return { id, folder, key: `${folder}${userId}/${id}` };
}

/** Client PUTs E2E ciphertext straight to S3 (skips nginx and Node RAM). */
export async function startDirectUpload({ type, userId, contentType, size = 0 }) {
  const { id, folder, key } = newMediaObject(type, userId);
  const bytes = Number(size) || 0;
  if (bytes > PART_SIZE) {
    const created = await s3.send(
      new CreateMultipartUploadCommand({
        Bucket: env.aws.bucket,
        Key: key,
        ContentType: 'application/octet-stream',
        Metadata: directMeta(userId, contentType),
        ServerSideEncryption: 'AES256',
      }),
    );
    const uploadId = created.UploadId;
    const n = Math.ceil(bytes / PART_SIZE);
    const parts = [];
    for (let partNumber = 1; partNumber <= n; partNumber++) {
      const url = await getSignedUrl(
        s3,
        new UploadPartCommand({
          Bucket: env.aws.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
        }),
        { expiresIn: PRESIGN_SECS },
      );
      parts.push({ partNumber, url });
    }
    return { key, id, folder, mode: 'multipart', uploadId, partSize: PART_SIZE, parts };
  }

  const url = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: env.aws.bucket,
      Key: key,
      ContentType: 'application/octet-stream',
    }),
    { expiresIn: PRESIGN_SECS },
  );
  return { key, id, folder, mode: 'put', url };
}

export async function completeDirectUpload({ key, uploadId, parts }) {
  if (uploadId) {
    const sorted = [...(parts || [])]
      .map((p) => ({
        PartNumber: Number(p.PartNumber ?? p.partNumber),
        ETag: String(p.ETag ?? p.etag ?? '').replaceAll('"', ''),
      }))
      .filter((p) => p.PartNumber > 0 && p.ETag)
      .sort((a, b) => a.PartNumber - b.PartNumber)
      .map((p) => ({ PartNumber: p.PartNumber, ETag: `"${p.ETag}"` }));
    await s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: env.aws.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: sorted },
      }),
    );
  }
}

export async function abortDirectUpload({ key, uploadId }) {
  if (!uploadId) return;
  await s3.send(
    new AbortMultipartUploadCommand({
      Bucket: env.aws.bucket,
      Key: key,
      UploadId: uploadId,
    }),
  );
}

export async function headMedia(key) {
  return s3.send(new HeadObjectCommand({ Bucket: env.aws.bucket, Key: key }));
}

function isDirectObject(metadata = {}, size = 0) {
  return metadata['x-direct'] === '1' || metadata['x-server-wrap'] === '0' || size > 24 * 1024 * 1024;
}

/** Presigned GET for large/direct blobs so download also skips the VPS. */
export async function downloadPlan(key) {
  const head = await headMedia(key);
  const size = head.ContentLength || 0;
  const metadata = head.Metadata || {};
  if (isDirectObject(metadata, size)) {
    const url = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: env.aws.bucket, Key: key }),
      { expiresIn: PRESIGN_SECS },
    );
    return { url, direct: true, size };
  }
  return { url: null, direct: false, size };
}

export async function streamMediaToResponse(key, res) {
  const head = await headMedia(key);
  const size = head.ContentLength || 0;
  const metadata = head.Metadata || {};
  if (isDirectObject(metadata, size)) {
    const obj = await s3.send(new GetObjectCommand({ Bucket: env.aws.bucket, Key: key }));
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-E2E', metadata['x-e2e'] || '1');
    if (size) res.setHeader('Content-Length', String(size));
    obj.Body.pipe(res);
    return;
  }
  try {
    const { buffer, contentType, metadata: meta } = await getEncryptedMediaBuffer(key);
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-E2E', meta['x-e2e'] || '1');
    res.send(buffer);
  } catch {
    const obj = await s3.send(new GetObjectCommand({ Bucket: env.aws.bucket, Key: key }));
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-E2E', '1');
    if (size) res.setHeader('Content-Length', String(size));
    obj.Body.pipe(res);
  }
}

export { FOLDERS, PART_SIZE, s3 };
