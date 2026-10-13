import type { NextFunction, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.ts';

interface WindowState {
  count: number;
  resetAt: number;
}

const WINDOW_MS = 60 * 60 * 1000;

interface HourlyLimitOptions {
  maxPerHour: number;
  disabledEnv: string;
  /** Completes "Too many requests — you can … N times an hour." */
  action: string;
}

/**
 * Per-user hourly limiter. Results aren't stored, so this is in-memory (like the
 * chat limiter) rather than counted from Mongo; it resets on restart.
 */
function hourlyRateLimiter({ maxPerHour, disabledEnv, action }: HourlyLimitOptions) {
  const windows = new Map<string, WindowState>();

  return function rateLimiter(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
    if (process.env[disabledEnv] === 'true') {
      next();
      return;
    }

    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Authentication required' });
      return;
    }

    const now = Date.now();
    let state = windows.get(userId);
    if (!state || now >= state.resetAt) {
      state = { count: 0, resetAt: now + WINDOW_MS };
      windows.set(userId, state);
    }

    state.count += 1;

    if (state.count > maxPerHour) {
      const retryAfterSeconds = Math.ceil((state.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        success: false,
        message: `Too many requests — you can ${action} ${maxPerHour} times an hour. Try again later.`,
        retryAfterSeconds,
      });
      return;
    }

    next();
  };
}

/** POST /pantry/meal-ideas */
export const mealIdeasRateLimiter = hourlyRateLimiter({
  maxPerHour: Number(process.env.MEAL_IDEAS_RATE_LIMIT_PER_HOUR || 20),
  disabledEnv: 'MEAL_IDEAS_RATE_LIMIT_DISABLED',
  action: 'get meal ideas',
});

/** POST /pantry/scan-photo */
export const photoScanRateLimiter = hourlyRateLimiter({
  maxPerHour: Number(process.env.PANTRY_PHOTO_SCAN_RATE_LIMIT_PER_HOUR || 30),
  disabledEnv: 'PANTRY_PHOTO_SCAN_RATE_LIMIT_DISABLED',
  action: 'scan a fridge photo',
});
