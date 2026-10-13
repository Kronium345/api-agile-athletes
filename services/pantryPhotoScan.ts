import axios, { type AxiosError } from 'axios';
import { ClarifaiServiceError, stripDataUrlPrefix } from './clarifaiClient.ts';
import { getGeminiModel } from './geminiFoodVision.ts';
import { prepareFoodScanBase64 } from '../utils/foodImagePrep.ts';
import { MAX_QUANTITY, MIN_QUANTITY, type PhotoScanInput } from '../utils/pantryValidation.ts';

export class PhotoScanError extends Error {
  statusCode: number;
  detail?: string;

  constructor(message: string, statusCode: number, detail?: string) {
    super(message);
    this.name = 'PhotoScanError';
    this.statusCode = statusCode;
    this.detail = detail;
  }
}

export interface PhotoScanItem {
  ingredientId: string;
  quantity: number;
}

export interface PhotoScanResult {
  /** Catalog ingredients seen in the photo, most confident first. */
  items: PhotoScanItem[];
  /** Foods the model saw that aren't in the catalog (shown to the user, not added). */
  otherFoods: string[];
}

const MAX_ITEMS = 60;
const MAX_OTHER_FOODS = 10;
const MAX_OTHER_FOOD_LENGTH = 40;

// The allowed ids are listed in the prompt and enforced in parsePhotoScanJson,
// rather than as a schema enum, so an id the model gets slightly wrong is
// dropped instead of failing the whole request.
const PHOTO_SCAN_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ingredientId: { type: 'string' },
          quantity: { type: 'integer' },
        },
        required: ['ingredientId', 'quantity'],
      },
    },
    otherFoods: { type: 'array', items: { type: 'string' } },
  },
  required: ['items', 'otherFoods'],
} as const;

const SYSTEM_PROMPT = `You list the ingredients visible in a photo of a fridge, cupboard or kitchen counter, for a meal-planning app.
Return ONLY JSON matching the schema.
Rules:
- items: one entry per ingredient you can actually see, using ONLY ids from the allowed list, spelled exactly as given.
- quantity: how many separate units you can count (e.g. 3 apples, 2 cartons of milk). Use 1 for a bunch, bag or anything uncountable.
- Packaged foods count when the label or packaging makes it clear what they are (e.g. a milk carton is "milk").
- otherFoods: short common English names of foods you can see that have no matching id. Leave out non-food objects, drinks other than juice and milk, and anything you are unsure about.
- Do not guess: leave out anything too blurry, hidden or ambiguous to identify.
- If the photo shows no food, return empty arrays.`;

function getApiKey(): string {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) {
    throw new PhotoScanError("Photo scanning isn't available right now.", 503, 'GEMINI_API_KEY is not configured');
  }
  return key;
}

function getTimeoutMs(): number {
  return Number(process.env.GEMINI_TIMEOUT_MS || 60_000);
}

function guessMimeType(cleanBase64: string): string {
  if (cleanBase64.startsWith('iVBOR')) return 'image/png';
  if (cleanBase64.startsWith('UklGR')) return 'image/webp';
  return 'image/jpeg';
}

/** Lowercase, spaces/hyphens → underscores, so "Bell pepper" and "bell-pepper" still match "bell_pepper". */
function toIdForm(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function clampQuantity(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return MIN_QUANTITY;
  return Math.min(MAX_QUANTITY, Math.max(MIN_QUANTITY, Math.round(n)));
}

/**
 * Parses Gemini's JSON text, keeping only allowed ids (merging duplicates) and
 * cleaning the free-text extras.
 */
export function parsePhotoScanJson(text: string, allowedIds: readonly string[]): PhotoScanResult {
  let parsed: unknown;
  try {
    const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    parsed = JSON.parse(cleaned);
  } catch {
    throw new PhotoScanError("Couldn't read that photo. Please try again.", 502, text.slice(0, 200));
  }

  const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as { items?: unknown; otherFoods?: unknown };
  const allowed = new Map(allowedIds.map((id) => [toIdForm(id), id]));

  const quantities = new Map<string, number>();
  for (const raw of Array.isArray(obj.items) ? obj.items : []) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as { ingredientId?: unknown; quantity?: unknown };
    if (typeof entry.ingredientId !== 'string') continue;
    const id = allowed.get(toIdForm(entry.ingredientId));
    if (!id) continue;
    quantities.set(id, Math.min(MAX_QUANTITY, (quantities.get(id) ?? 0) + clampQuantity(entry.quantity)));
  }

  const seenOther = new Set<string>();
  const otherFoods: string[] = [];
  for (const raw of Array.isArray(obj.otherFoods) ? obj.otherFoods : []) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim().slice(0, MAX_OTHER_FOOD_LENGTH);
    const key = name.toLowerCase();
    // Skip blanks, repeats and anything that is really one of the allowed ids.
    if (!name || seenOther.has(key) || allowed.has(toIdForm(name))) continue;
    seenOther.add(key);
    otherFoods.push(name);
    if (otherFoods.length >= MAX_OTHER_FOODS) break;
  }

  return {
    items: [...quantities].slice(0, MAX_ITEMS).map(([ingredientId, quantity]) => ({ ingredientId, quantity })),
    otherFoods,
  };
}

function extractText(data: unknown): string | null {
  const candidates = (data as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> } | null)
    ?.candidates;
  const parts = candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || '').join('').trim();
  return text || null;
}

/**
 * One fridge photo → catalog ingredients via Gemini vision. The fallback for
 * foods the on-device detector doesn't know yet; the image is not stored.
 */
export async function scanPantryPhoto(input: PhotoScanInput): Promise<PhotoScanResult> {
  let imageBase64: string;
  try {
    imageBase64 = await prepareFoodScanBase64(stripDataUrlPrefix(input.imageBase64));
  } catch (error: unknown) {
    if (error instanceof ClarifaiServiceError) {
      throw new PhotoScanError(error.message, error.statusCode);
    }
    throw error;
  }

  const model = getGeminiModel();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  try {
    const response = await axios.post(
      url,
      {
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: guessMimeType(imageBase64), data: imageBase64 } },
              { text: `Allowed ingredient ids (JSON array): ${JSON.stringify(input.ingredientIds)}` },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: PHOTO_SCAN_SCHEMA,
        },
      },
      {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': getApiKey() },
        timeout: getTimeoutMs(),
        maxBodyLength: 20 * 1024 * 1024,
        maxContentLength: 20 * 1024 * 1024,
        validateStatus: (s) => s >= 200 && s < 300,
      }
    );

    const text = extractText(response.data);
    if (!text) {
      throw new PhotoScanError("Couldn't read that photo. Please try again.", 502, 'Empty Gemini response');
    }
    return parsePhotoScanJson(text, input.ingredientIds);
  } catch (error: unknown) {
    if (error instanceof PhotoScanError) throw error;

    if (axios.isAxiosError(error)) {
      const axiosErr = error as AxiosError<{ error?: { message?: string } }>;
      const status = axiosErr.response?.status;
      const detail = axiosErr.response?.data?.error?.message || axiosErr.message;

      if (axiosErr.code === 'ECONNABORTED' || axiosErr.message.includes('timeout')) {
        throw new PhotoScanError('The photo scan took too long. Please try again.', 504, detail);
      }
      if (status === 400 || status === 422) {
        throw new PhotoScanError("Couldn't read that photo. Try another one.", 400, detail);
      }
      if (status === 429) {
        throw new PhotoScanError('Too many requests right now. Please try again shortly.', 429, detail);
      }
      if (status === 401 || status === 403) {
        throw new PhotoScanError("Photo scanning isn't available right now.", 503, detail);
      }
      throw new PhotoScanError('Photo scanning is temporarily unavailable. Please try again.', 502, detail);
    }

    throw new PhotoScanError('Photo scanning is temporarily unavailable. Please try again.', 502, (error as Error).message);
  }
}
