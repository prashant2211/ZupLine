import { HybridRateLimiter, AimdController } from '../services/rateLimit/tokenBucket.js';
import { env } from '../config/env.js';

const limiterFor = (maxEvents) =>
  new HybridRateLimiter({
    bucket: { capacity: env.rateLimit.capacity, refillPerSec: env.rateLimit.refillPerSec },
    sliding: { windowMs: 60_000, maxEvents },
  });

export const aimd = new AimdController({ min: 1, max: 64, initial: 8 });

const limitWith = (limiter) => (req, res, next) => {
  const key = req.user?._id || req.ip || 'anon';
  if (!limiter.allow(key)) {
    aimd.onCongestion();
    res.setHeader('Retry-After', '1');
    res.setHeader('X-AIMD-Window', String(aimd.window));
    return res.status(429).json({ error: 'Rate limit exceeded', aimdWindow: aimd.window });
  }
  aimd.onSuccess();
  res.setHeader('X-AIMD-Window', String(aimd.window));
  next();
};

export const rateLimitMiddleware = limitWith(limiterFor(180));

/** Counted apart, so scrolling a feed can never hold up someone's messages. */
export const socialRateLimit = limitWith(limiterFor(300));

export const workRateLimit = limitWith(limiterFor(600));
