import type { NextFunction, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.ts';

interface WindowState {
  count: number;
  resetAt: number;
}

const windows = new Map<string, WindowState>();

const WINDOW_MS = 60 * 60 * 1000;
const MAX_REQUESTS = Number(process.env.MEAL_IDEAS_RATE_LIMIT_PER_HOUR || 20);

/**
 * Per-user hourly limit for POST /pantry/meal-ideas. Ideas aren't stored, so this is
 * in-memory (like the chat limiter) rather than counted from Mongo; it resets on restart.
 */
export function mealIdeasRateLimiter(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (process.env.MEAL_IDEAS_RATE_LIMIT_DISABLED === 'true') {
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

  if (state.count > MAX_REQUESTS) {
    const retryAfterSeconds = Math.ceil((state.resetAt - now) / 1000);
    res.setHeader('Retry-After', String(retryAfterSeconds));
    res.status(429).json({
      success: false,
      message: `Too many requests — you can get meal ideas ${MAX_REQUESTS} times an hour. Try again later.`,
      retryAfterSeconds,
    });
    return;
  }

  next();
}
