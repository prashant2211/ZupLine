import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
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

export { FOLDERS };
