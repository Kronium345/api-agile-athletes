import express, { Response } from 'express';
import { authenticate, AuthenticatedRequest } from '../middleware/auth.ts';
import { getCaloriePreferences } from '../models/caloriePreferences.ts';
import { ensurePantryIndexes, getPantryItems, replacePantryItems } from '../models/pantry.ts';
import { generateMealIdeas, MealIdeasError } from '../services/pantryMealIdeas.ts';
import { mealIdeasRateLimiter } from '../utils/mealIdeasRateLimit.ts';
import { validateMealIdeasBody, validatePantryItems } from '../utils/pantryValidation.ts';

const router = express.Router();

router.use(async (_req, _res, next) => {
  try {
    await ensurePantryIndexes();
    next();
  } catch (err) {
    next(err);
  }
});

/** The user's saved pantry. Always 200 with `items: []` when empty — the app reads 404 as "not deployed". */
router.get('/', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const items = await getPantryItems(req.userId!);
    return res.json({ success: true, items });
  } catch (error: unknown) {
    console.error('GET /pantry error:', error);
    return res.status(500).json({ success: false, message: "Couldn't load your pantry. Please try again." });
  }
});

/** Replaces the user's pantry items (upsert). */
router.put('/', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = validatePantryItems(req.body);
  if (parsed.ok === false) {
    return res.status(400).json({ success: false, message: parsed.message });
  }

  try {
    const items = await replacePantryItems(req.userId!, parsed.value);
    return res.json({ success: true, items });
  } catch (error: unknown) {
    console.error('PUT /pantry error:', error);
    return res.status(500).json({ success: false, message: "Couldn't save your pantry. Please try again." });
  }
});

/** Text-only meal suggestions from ingredient names (no images reach the server). */
router.post('/meal-ideas', authenticate, mealIdeasRateLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = validateMealIdeasBody(req.body);
  if (parsed.ok === false) {
    return res.status(400).json({ success: false, message: parsed.message });
  }

  try {
    // The calorie goal is a nice-to-have for the prompt; never fail the request over it.
    const preferences = await getCaloriePreferences(req.userId!).catch(() => null);
    const ideas = await generateMealIdeas({
      ...parsed.value,
      dailyCalorieTarget: preferences?.dailyCalorieIntake ?? null,
    });
    return res.json({ success: true, ideas });
  } catch (error: unknown) {
    if (error instanceof MealIdeasError) {
      console.error('[pantry] meal ideas failed:', error.statusCode, error.detail || error.message);
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error('POST /pantry/meal-ideas error:', error);
    return res.status(500).json({ success: false, message: "Couldn't come up with meal ideas right now. Please try again." });
  }
});

export default router;
