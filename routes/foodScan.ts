import express, { Request, Response } from 'express';
import { ObjectId } from 'mongodb';
import { authenticate, type AuthenticatedRequest } from '../middleware/auth.ts';
import {
  createFoodScan,
  deleteFoodScan,
  findScansInRange,
  getFoodScanById,
  getFoodScansByUserId,
  serializeScan,
} from '../models/foodScan.ts';
import { stripDataUrlPrefix } from '../services/clarifaiClient.ts';
import {
  analyzeImage,
  foodKeywords,
  getNutritionForFoodName,
  hasTrustedPrimaryNutrition,
  isFoodScanResult,
  mapFoodItemForResponse,
  nutrientsWithAliases,
  searchFoodNutrition,
  type FoodItemWithNutrition,
} from '../services/foodService.ts';
import { buildFoodScanApiPayload } from '../services/foodScanResponse.ts';
import { openFoodImageStream } from '../services/foodImageService.ts';
import { attachFoodImages, diversifyByFoodImage, resolveFoodImageUrl } from '../services/foodImageResolver.ts';
import {
  foodAnalysisErrorToHttp,
  isFoodAnalysisServiceError,
} from '../utils/foodAnalysisErrors.ts';
import {
  endOfDay,
  endOfMonth,
  endOfWeek,
  formatYyyyMmDd,
  parseYyyyMmDd,
  startOfDay,
  startOfMonth,
  startOfWeek,
} from '../utils/dateRanges.ts';
import { isSelfOr403 } from '../utils/ownership.ts';
import { routeParam } from '../utils/routeParams.ts';
import { sendPremiumRequired, startPremiumUse } from '../services/premiumAccess.ts';

const router = express.Router();

type ScanDocument = Awaited<ReturnType<typeof getFoodScanById>>;

function mapFoodItemsForResponse(items: FoodItemWithNutrition[]) {
  return items.map((item) => ({
    ...item,
    nutrients: item.nutrients ? nutrientsWithAliases(item.nutrients) : null,
    // Always the catalog path, overriding any upstream URL stored on older scans.
    imageUrl: resolveFoodImageUrl(item.name) ?? null,
  }));
}

/**
 * Thumbnails are derived from the food name on read, so scans saved before food
 * images existed get one too. The catalog lookup is in-process, so this costs
 * nothing per item and needs no batching.
 */
function mapScanForResponse(scan: ScanDocument) {
  if (!scan) return null;
  const serialized = serializeScan(scan);
  return {
    ...serialized,
    foodItems: mapFoodItemsForResponse(scan.foodItems),
  };
}

function mapScansForResponse(scans: ScanDocument[]) {
  return scans.map((scan) => mapScanForResponse(scan));
}

function mapOneScanForResponse(scan: ScanDocument) {
  return mapScanForResponse(scan);
}

/** Adds thumbnails to the primary, alternates, and items of a vision analysis. */
function attachAnalysisImages<
  T extends {
    primary: FoodItemWithNutrition | null;
    alternates: FoodItemWithNutrition[];
    foodItems: FoodItemWithNutrition[];
  },
>(analysis: T): T {
  const withImage = <I extends FoodItemWithNutrition>(item: I): I => {
    const imageUrl = resolveFoodImageUrl(item.name);
    return imageUrl ? { ...item, imageUrl } : item;
  };

  return {
    ...analysis,
    primary: analysis.primary ? withImage(analysis.primary) : null,
    alternates: analysis.alternates.map(withImage),
    foodItems: analysis.foodItems.map(withImage),
  };
}

router.post('/', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const { userId: claimedUserId, foodItems } = req.body as { userId?: string; foodItems?: FoodItemWithNutrition[] };

  if (!isSelfOr403(req, claimedUserId, res)) return;
  const userId = req.userId!;

  try {
    const withImages = attachFoodImages(foodItems || []);
    const saved = await createFoodScan(userId, withImages);
    return res.status(201).json(mapOneScanForResponse(saved));
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Error creating food scan', error: err.message });
  }
});

/**
 * Streams a food thumbnail through this API.
 *
 * Upstream hosts are not usable directly from the app: Wikimedia answers 403 to
 * the User-Agent React Native's Android image loader sends. This mirrors the
 * exercise GIF proxy so the client only ever loads images from our own origin.
 *
 * Declared before the `/:userId` routes so it is not swallowed by them.
 */
router.get('/image', async (req: Request, res: Response) => {
  const src = typeof req.query.src === 'string' ? req.query.src.trim() : '';
  const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';

  if (!src && !name) {
    return res.status(400).json({ message: 'Query parameter src or name is required' });
  }

  try {
    const image = await openFoodImageStream({ src, name });
    if (!image) {
      // No image for this food — the client falls back to its placeholder tile.
      return res.status(404).json({ message: 'No image for that food' });
    }

    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Cache-Control', 'public, max-age=604800');
    image.stream.pipe(res);
  } catch (error: unknown) {
    const err = error as Error;
    console.log(`[food-image] proxy failed for ${name || src}:`, err.message);
    if (!res.headersSent) {
      res.status(404).json({ message: 'Image not available' });
    }
  }
});

router.get('/search', async (req: Request, res: Response) => {
  try {
    const query = typeof req.query.q === 'string' ? req.query.q : req.query.query;
    if (!query || !String(query).trim()) {
      return res.status(400).json({ message: 'Query parameter q (or query) is required' });
    }

    // Prefer distinct thumbnails in the list. FitVete returns many nutrition
    // variants that share one catalog image; over-fetch then keep one row per image.
    const limit = Math.min(Number(req.query.limit) || 4, 8);
    const fetchLimit = Math.min(Math.max(limit * 4, 12), 24);
    const results = diversifyByFoodImage(
      await searchFoodNutrition(String(query).trim(), fetchLimit),
      limit
    );

    return res.status(200).json({
      query: String(query).trim(),
      results: results.map((r) => ({
        name: r.name,
        fdcId: r.fdcId,
        nutrients: r.nutrients,
        imageUrl: resolveFoodImageUrl(r.name) ?? null,
      })),
    });
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Could not search foods', error: err.message });
  }
});

/** Save a manually corrected food after a low-confidence scan. */
router.post('/confirm', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const { userId: claimedUserId, foodName } = req.body as { userId?: string; foodName?: string };

  if (!isSelfOr403(req, claimedUserId, res)) return;
  const userId = req.userId!;
  if (!foodName?.trim()) {
    return res.status(400).json({ message: 'foodName is required' });
  }

  try {
    const primary = await getNutritionForFoodName(foodName.trim());
    if (!primary.nutrients) {
      return res.status(422).json({
        success: false,
        message: 'No nutrition data found for that food name. Try a different search.',
      });
    }

    const [primaryWithImage] = attachFoodImages([primary]);
    const saved = await createFoodScan(userId, [primaryWithImage]);
    const mapped = mapOneScanForResponse(saved);
    return res.status(201).json({
      ...mapped,
      primary: mapFoodItemForResponse(primaryWithImage),
      foodItems: [mapFoodItemForResponse(primaryWithImage)],
      identificationQuality: 'high',
      needsManualSelection: false,
    });
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Error saving food scan', error: err.message });
  }
});

router.post('/analyze', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const { userId: claimedUserId, imagePath } = req.body as { userId?: string; imagePath?: string };

  if (!isSelfOr403(req, claimedUserId, res)) return;
  const userId = req.userId!;
  if (!imagePath) {
    return res.status(400).json({ message: 'Image path is required' });
  }

  try {
    if (!(await startPremiumUse(userId, 'premiumOnly'))) return sendPremiumRequired(res);

    const imageBase64 = stripDataUrlPrefix(imagePath);
    const rawAnalysis = await analyzeImage(imageBase64);

    if (!isFoodScanResult(rawAnalysis)) {
      return res.status(422).json({
        success: false,
        message:
          rawAnalysis.identificationMessage ||
          'Could not identify food in the image. Try another photo.',
      });
    }

    const analysis = attachAnalysisImages(rawAnalysis);
    const payload = buildFoodScanApiPayload(analysis);

    if (!hasTrustedPrimaryNutrition(analysis)) {
      return res.status(200).json({
        success: true,
        saved: false,
        ...payload,
        message:
          analysis.identificationMessage ||
          'Food detected but not confident enough to auto-log. Pick an alternate or confirm with search.',
      });
    }

    const saved = await createFoodScan(userId, [analysis.primary!]);
    const mapped = mapOneScanForResponse(saved);
    return res.status(201).json({
      success: true,
      saved: true,
      ...mapped,
      ...payload,
    });
  } catch (error: unknown) {
    if (isFoodAnalysisServiceError(error)) {
      console.error('Food analysis error:', error.statusCode, error.message);
      const { status, body } = foodAnalysisErrorToHttp(error);
      return res.status(status).json(body);
    }
    const err = error as { message?: string };
    console.error('Error analyzing image', err.message || err);
    return res.status(500).json({
      success: false,
      message: 'Could not analyze image. Please try again shortly.',
    });
  }
});

router.get('/scans/month/:year/:month', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const year = Number(routeParam(req.params.year));
    const month = Number(routeParam(req.params.month));
    if (!year || !month || month < 1 || month > 12) {
      return res.status(400).json({ message: 'Invalid year or month' });
    }

    const userId = req.userId!;
    const start = startOfMonth(year, month);
    const end = endOfMonth(year, month);
    const scans = await findScansInRange(start, end, userId);

    return res.json({
      totalScans: scans.length,
      scans: mapScansForResponse(scans),
    });
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Failed to fetch monthly scans', error: err.message });
  }
});

router.get('/scans/week', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const scans = await findScansInRange(startOfWeek(), endOfWeek(), userId);
    return res.json({
      totalScans: scans.length,
      scans: mapScansForResponse(scans),
    });
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Failed to fetch weekly scans', error: err.message });
  }
});

router.get('/scans/today', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const today = new Date();
    const scans = await findScansInRange(startOfDay(today), endOfDay(today), userId);
    return res.json({
      totalScans: scans.length,
      scans: mapScansForResponse(scans),
    });
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Failed to fetch today scans', error: err.message });
  }
});

router.get('/scans/date/:date', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const day = parseYyyyMmDd(routeParam(req.params.date));
    if (!day) {
      return res.status(400).json({ message: 'Invalid date format. Use YYYY-MM-DD' });
    }

    const userId = req.userId!;
    const scans = await findScansInRange(startOfDay(day), endOfDay(day), userId);
    return res.json({ scans: mapScansForResponse(scans) });
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Failed to fetch scans for date', error: err.message });
  }
});

router.get('/scans/last-three-days', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.userId!;
    const days: Array<{ date: string; scans: ScanDocument[] }> = [];

    for (let i = 2; i >= 0; i--) {
      const day = new Date();
      day.setDate(day.getDate() - i);
      days.push({
        date: formatYyyyMmDd(day),
        scans: await findScansInRange(startOfDay(day), endOfDay(day), userId),
      });
    }

    const data = days.map((day) => ({
      date: day.date,
      scans: mapScansForResponse(day.scans),
    }));

    return res.json({ data });
  } catch (error: unknown) {
    const err = error as Error;
    console.error('Error fetching scans for last three days', err);
    return res.status(500).json({ message: 'Failed to fetch last three days', error: err.message });
  }
});

router.get('/:userId', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = routeParam(req.params.userId);
    if (!isSelfOr403(req, userId, res)) return;
    const scans = await getFoodScansByUserId(userId);
    return res.json(mapScansForResponse(scans));
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Error fetching food scans', error: err.message });
  }
});

router.get('/:userId/:id', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = routeParam(req.params.userId);
    if (!isSelfOr403(req, userId, res)) return;
    const id = routeParam(req.params.id);

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid scan ID' });
    }

    const scan = await getFoodScanById(userId, id);
    if (!scan) {
      return res.status(404).json({ message: 'Food scan not found' });
    }

    return res.json(mapOneScanForResponse(scan));
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Error fetching food scan', error: err.message });
  }
});

router.delete('/:userId/:id', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = routeParam(req.params.userId);
    if (!isSelfOr403(req, userId, res)) return;
    const id = routeParam(req.params.id);

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid scan ID' });
    }

    const deleted = await deleteFoodScan(userId, id);
    if (!deleted) {
      return res.status(404).json({ message: 'Food scan not found' });
    }

    return res.json({ message: 'Food scan deleted successfully' });
  } catch (error: unknown) {
    const err = error as Error;
    return res.status(500).json({ message: 'Error deleting food scan', error: err.message });
  }
});

export { foodKeywords };
export default router;
