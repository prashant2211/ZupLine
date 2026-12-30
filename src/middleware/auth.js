import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { User } from '../models/User.js';

export function signToken(user) {
  return jwt.sign(
    {
      sub: user._id,
      phone: user.phone,
      partition: user.tenantPartition,
    },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn },
  );
}

export async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    let payload;
    try {
      payload = jwt.verify(token, env.jwtSecret);
    } catch {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const user = await User.findById(payload.sub).lean();
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    req.user = user;
    req.auth = payload;
    return next();
  } catch (err) {
    // The database did not answer. That does not mean the person is signed out.
    return next(err);
  }
}

/** Enforce tenant isolation — user can only touch their partition / own resources. */
export function assertUserIsolation(req, resourceUserId) {
  if (String(req.user._id) !== String(resourceUserId)) {
    const err = new Error('Forbidden: user data isolation');
    err.status = 403;
    throw err;
  }
}
