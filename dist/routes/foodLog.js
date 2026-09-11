import express from 'express';
import { addCaloriesToDailyIntake } from "../models/caloriePreferences.js";
import { createFoodLog, getFoodLogsByUserId, serializeLog } from "../models/foodLog.js";
import { resolveFoodImageUrl } from "../services/foodImageResolver.js";
import { sanitizeImageUrl } from "../utils/foodImageUrl.js";
import { routeParam } from "../utils/routeParams.js";
const router = express.Router();
router.post('/log', async (req, res) => {
    const { userId, label, cal, carbohydrates, fats, proteins, sugars, imageUrl } = req.body;
    if (!userId || !label || cal === undefined) {
        return res.status(400).json({ message: 'userId, label, and cal are required' });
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
        const serialized = serializeLog(foodLogEntry);
        return res.status(201).send({
            ...serialized,
            imageUrl: serialized.imageUrl ?? resolveFoodImageUrl(label) ?? null,
        });
    }
    catch (error) {
        const err = error;
        return res.status(400).json({ message: 'Failed to log food', error: err.message });
    }
});
router.get('/log/:userId', async (req, res) => {
    try {
        const dateParam = typeof req.query.date === 'string' ? req.query.date : undefined;
        const foodLog = await getFoodLogsByUserId(routeParam(req.params.userId), dateParam);
        const serialized = foodLog.map((entry) => serializeLog(entry));
        // Thumbnails are derived from the label on read, so entries logged before food
        // images existed get one too.
        return res.send(serialized.map((entry) => ({
            ...entry,
            imageUrl: entry.imageUrl ?? resolveFoodImageUrl(entry.label) ?? null,
        })));
    }
    catch (error) {
        const err = error;
        return res.status(500).json({ message: 'Failed to fetch food logs', error: err.message });
    }
});
export default router;
