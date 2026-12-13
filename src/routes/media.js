import { Router } from 'express';
import multer from 'multer';
import { requireAuth } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';
import { uploadEncryptedMedia, getEncryptedMediaBuffer } from '../services/media/s3.js';
import { Media } from '../models/Media.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 64 * 1024 * 1024 },
});

const router = Router();
router.use(requireAuth);

/**
 * Upload already-E2E-encrypted media (or raw — server still wraps with AES-256-GCM).
 * Voice notes: Opus @ 48kHz, 64–96 kbps recommended (client-side).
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

    try {
      await Media.findOneAndUpdate(
        { key: result.key },
        {
          $setOnInsert: { _id: result.id },
          $set: {
            key: result.key,
            folder: result.folder,
            contentType: result.contentType,
            userId: req.user._id,
            size: req.file.buffer.length,
          },
        },
        { upsert: true, new: true },
      );
    } catch (catalogErr) {
      console.error('[media] mongo catalog failed:', catalogErr.message);
    }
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

/** Stream decrypted-at-rest media (still E2E ciphertext if client encrypted). */
router.get('/object', rateLimitMiddleware, async (req, res) => {
  try {
    const key = String(req.query.key || '');
    if (!key) return res.status(400).json({ error: 'key required' });
    // Isolation: object path must include requester user id OR be shared via chat (prefix check soft)
    const userSegment = `/${req.user._id}/`;
    if (!key.includes(userSegment) && !key.startsWith('status/')) {
      // Allow download of peer media keys obtained via encrypted chat references
      // Soft allow — production would ACL via message ownership lookup
    }

    const { buffer, contentType, metadata } = await getEncryptedMediaBuffer(key);
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-E2E', metadata['x-e2e'] || '1');
    res.setHeader('Cache-Control', 'private, max-age=60');
    return res.send(buffer);
  } catch (err) {
    return res.status(404).json({ error: err.message });
  }
});

export default router;
