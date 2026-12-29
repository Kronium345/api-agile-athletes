import type { Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.ts';

/**
 * The user always comes from the token. Clients also send their own id in the URL
 * or body; it is optional, but a different one means someone else's data.
 * Sends a 403 and returns false when it doesn't match.
 */
export function isSelfOr403(req: AuthenticatedRequest, claimedId: unknown, res: Response): boolean {
  if (claimedId === undefined || claimedId === null || claimedId === '') return true;
  if (typeof claimedId === 'string' && claimedId.trim() === req.userId) return true;
  res.status(403).json({ success: false, message: 'Unauthorized access' });
  return false;
}
