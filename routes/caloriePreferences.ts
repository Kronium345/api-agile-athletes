import express, { Response } from 'express';
import { authenticate, type AuthenticatedRequest } from '../middleware/auth.ts';
import {
  getCaloriePreferences,
  upsertCaloriePreferences,
  type ActivityLevel,
  type MealPreferences,
} from '../models/caloriePreferences.ts';
import { isSelfOr403 } from '../utils/ownership.ts';
import { routeParam } from '../utils/routeParams.ts';

const router = express.Router();

router.post('/preferences', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const {
    userId: claimedUserId,
    currentWeight,
    goalWeight,
    dailyCalorieIntake,
    activityLevel,
    mealPreferences,
  } = req.body as {
    userId?: string;
    currentWeight?: number;
    goalWeight?: number;
    dailyCalorieIntake?: number;
    activityLevel?: ActivityLevel;
    mealPreferences?: MealPreferences;
  };

  if (!isSelfOr403(req, claimedUserId, res)) return;
  const userId = req.userId!;
  if (currentWeight === undefined || !activityLevel) {
    return res.status(400).json({
      message: 'currentWeight and activityLevel are required',
    });
  }

  try {
    const preferences = await upsertCaloriePreferences({
      userId,
      currentWeight: Number(currentWeight),
      goalWeight: goalWeight !== undefined ? Number(goalWeight) : undefined,
      dailyCalorieIntake: Number(dailyCalorieIntake ?? 0),
      activityLevel,
      mealPreferences,
    });
    return res.status(201).send(preferences);
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(400).json({ message: 'Failed to save preferences', error: err.message });
  }
});

router.get('/preferences/:userId', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = routeParam(req.params.userId);
    if (!isSelfOr403(req, userId, res)) return;

    const preferences = await getCaloriePreferences(userId);
    if (!preferences) {
      return res.status(404).send();
    }
    return res.send(preferences);
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Failed to fetch preferences', error: err.message });
  }
});

export default router;
