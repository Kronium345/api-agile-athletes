import express, { Response } from 'express';
import { authenticate, type AuthenticatedRequest } from '../middleware/auth.ts';
import { addCaloriesToDailyIntake } from '../models/caloriePreferences.ts';
import { createFoodLog, getFoodLogsByUserId, serializeLog } from '../models/foodLog.ts';
import { resolveFoodImageUrl } from '../services/foodImageResolver.ts';
import { sanitizeImageUrl } from '../utils/foodImageUrl.ts';
import { isSelfOr403 } from '../utils/ownership.ts';
import { routeParam } from '../utils/routeParams.ts';

const router = express.Router();

router.post('/log', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const { userId: claimedUserId, label, cal, carbohydrates, fats, proteins, sugars, imageUrl } = req.body as {
    userId?: string;
    label?: string;
    cal?: number;
    carbohydrates?: number;
    fats?: number;
    proteins?: number;
    sugars?: number;
    imageUrl?: string;
  };

  if (!isSelfOr403(req, claimedUserId, res)) return;
  const userId = req.userId!;
  if (!label || cal === undefined) {
    return res.status(400).json({ message: 'label and cal are required' });
  }

  try {
    // Only a genuine external URL is worth storing. Thumbnails we derive ourselves
    // are recomputed from the label on read, so there is nothing to persist.
    const foodLogEntry = await createFoodLog({
      userId,
      label,
      cal: Number(cal),
      carbohydrates: Number(carbohydrates ?? 0),
      fats: Number(fats ?? 0),
      proteins: Number(proteins ?? 0),
      sugars: Number(sugars ?? 0),
      imageUrl: sanitizeImageUrl(imageUrl),
    });

    await addCaloriesToDailyIntake(userId, Number(cal));

    const serialized = serializeLog(foodLogEntry as typeof foodLogEntry & { _id?: unknown });
    return res.status(201).send({
      ...serialized,
      imageUrl: serialized.imageUrl ?? resolveFoodImageUrl(label) ?? null,
    });
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(400).json({ message: 'Failed to log food', error: err.message });
  }
});

router.get('/log/:userId', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = routeParam(req.params.userId);
    if (!isSelfOr403(req, userId, res)) return;

    const dateParam =
      typeof req.query.date === 'string' ? req.query.date : undefined;
    const foodLog = await getFoodLogsByUserId(userId, dateParam);
    const serialized = foodLog.map((entry) =>
      serializeLog(entry as typeof entry & { _id?: unknown })
    );

    // Thumbnails are derived from the label on read, so entries logged before food
    // images existed get one too.
    return res.send(
      serialized.map((entry) => ({
        ...entry,
        imageUrl: entry.imageUrl ?? resolveFoodImageUrl(entry.label) ?? null,
      }))
    );
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Failed to fetch food logs', error: err.message });
  }
});

export default router;
