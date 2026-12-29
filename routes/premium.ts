import express, { Response } from 'express';
import { authenticate, AuthenticatedRequest } from '../middleware/auth.ts';
import { getPremiumAccess } from '../services/premiumAccess.ts';

const router = express.Router();

/** Premium status and the free goes left, so the app knows what to unlock. */
router.get('/access', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json({ success: true, ...(await getPremiumAccess(req.userId!)) });
  } catch (error: unknown) {
    console.error('GET /premium/access error:', error);
    return res.status(500).json({ success: false, message: "Couldn't check your Premium status." });
  }
});

export default router;
