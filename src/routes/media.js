import { Router } from 'express';
import multer from 'multer';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import {
  uploadEncryptedMedia,
  startDirectUpload,
  completeDirectUpload,
  abortDirectUpload,
  streamMediaToResponse,
  downloadPlan,
} from '../services/media/s3.js';
import { Media } from '../models/Media.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 32 * 1024 * 1024 },
});

const router = Router();
router.use(requireAuth);

/** Social and Work files are not encrypted by the phone, so only their own routes may open them. */
router.use((req, res, next) => {
  const key = String(req.body?.key || req.query?.key || '');
  if (/^\/*(social|work)\//i.test(key)) return res.status(404).json({ error: 'Not found' });
  return next();
});

async function catalogMedia({ key, id, folder, contentType, userId, size }) {
  try {
    await Media.findOneAndUpdate(
      { key },
      {
        $setOnInsert: { _id: id },
        $set: {
          key,
          folder,
          contentType,
          userId,
          size: Number(size) || 0,
        },
      },
      { upsert: true, new: true },
    );
  } catch (catalogErr) {
    console.error('[media] mongo catalog failed:', catalogErr.message);
  }
}

/**
 * Direct-to-S3 upload. The phone encrypts on disk and PUTs ciphertext to S3,
 * so nginx/Node never see the bytes (no 1 MB proxy cap).
 */
router.post('/uploads', rateLimitMiddleware, async (req, res) => {
  try {
    const type = req.body?.type || 'images';
    const mime = req.body?.mime || 'application/octet-stream';
    const size = Number(req.body?.size) || 0;
    const result = await startDirectUpload({
      type,
      userId: req.user._id,
      contentType: mime,
      size,
    });
    return res.status(201).json(result);
  } catch (err) {
    console.error('[media] start upload failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

router.post('/uploads/complete', rateLimitMiddleware, async (req, res) => {
  try {
    const key = String(req.body?.key || '');
    if (!key) return res.status(400).json({ error: 'key required' });
    await completeDirectUpload({
      key,
      uploadId: req.body?.uploadId,
      parts: req.body?.parts,
    });
    const id = key.split('/').pop();
    const folder = key.split('/')[0] ? `${key.split('/')[0]}/` : 'images/';
    await catalogMedia({
      key,
      id,
      folder,
      contentType: req.body?.mime || 'application/octet-stream',
      userId: req.user._id,
      size: req.body?.size,
    });
    console.log('[media] direct s3', key, req.body?.size || 0);
    return res.json({ key, id, folder });
  } catch (err) {
    console.error('[media] complete upload failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

router.post('/uploads/abort', rateLimitMiddleware, async (req, res) => {
  try {
    await abortDirectUpload({
      key: String(req.body?.key || ''),
      uploadId: req.body?.uploadId,
    });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/download-url', rateLimitMiddleware, async (req, res) => {
  try {
    const key = String(req.query.key || '');
    if (!key) return res.status(400).json({ error: 'key required' });
    const plan = await downloadPlan(key);
    return res.json(plan);
  } catch (err) {
    return res.status(404).json({ error: err.message });
  }
});

/**
 * Small uploads only (profile / voice fallback). Chat media uses /uploads.
 */
router.post('/upload', rateLimitMiddleware, upload.single('file'), async (req, res) => {
  try {
    const type = req.body?.type || 'images';
    if (!req.file) return res.status(400).json({ error: 'file required' });
    const alreadyEncrypted = req.body?.e2e !== 'false';

    const result = await uploadEncryptedMedia({
      type,
      buffer: req.file.buffer,
      contentType: req.file.mimetype || req.body?.mime || 'application/octet-stream',
      userId: req.user._id,
      alreadyEncrypted,
      metadata: {
        durationMs: req.body?.durationMs || '',
        opusBitrate: req.body?.opusBitrate || '',
        sampleRate: req.body?.sampleRate || '48000',
      },
    });

    await catalogMedia({
      key: result.key,
      id: result.id,
      folder: result.folder,
      contentType: result.contentType,
      userId: req.user._id,
      size: req.file.buffer.length,
    });
    console.log('[media] s3+mongo', type, req.file.buffer.length);

    return res.status(201).json({
      key: result.key,
      id: result.id,
      contentType: result.contentType,
      folder: result.folder,
    });
  } catch (err) {
    console.error('[media] upload failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

/** Stream media. Large/direct objects are piped from S3; old wrapped objects are unwrapped. */
router.get('/object', rateLimitMiddleware, async (req, res) => {
  try {
    const key = String(req.query.key || '');
    if (!key) return res.status(400).json({ error: 'key required' });
    res.setHeader('Cache-Control', 'private, max-age=60');
    await streamMediaToResponse(key, res);
  } catch (err) {
    if (!res.headersSent) return res.status(404).json({ error: err.message });
  }
});

export default router;
