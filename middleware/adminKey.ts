import { createHash, timingSafeEqual } from 'crypto';
import { NextFunction, Request, Response } from 'express';

/**
 * Shared-secret gate for internal moderation routes.
 *
 * There is no admin user role yet, and verified/featured badges must not be
 * self-servable by trainers, so these routes sit behind an out-of-band key sent as
 * `x-admin-key`. Missing key in the environment means the routes stay closed.
 */
export function requireAdminKey(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.ADMIN_API_KEY?.trim();
  if (!expected) {
    res.status(503).json({ success: false, error: 'Admin API is not configured' });
    return;
  }

  const headerValue = req.headers['x-admin-key'];
  const provided = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!provided) {
    res.status(401).json({ success: false, error: 'Admin key required' });
    return;
  }

  // Hash both sides so the compare is constant time regardless of length.
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  if (!timingSafeEqual(a, b)) {
    res.status(403).json({ success: false, error: 'Invalid admin key' });
    return;
  }

  next();
}

export function isAdminApiConfigured(): boolean {
  return Boolean(process.env.ADMIN_API_KEY?.trim());
}
