import type { PantryItem } from '../models/pantry.ts';

export const MAX_PANTRY_ITEMS = 200;
export const MAX_INGREDIENT_ID_LENGTH = 64;
export const MIN_QUANTITY = 1;
export const MAX_QUANTITY = 99;
export const MAX_MEAL_IDEA_INGREDIENTS = 60;
export const MAX_INGREDIENT_NAME_LENGTH = 60;

const MAX_NAME_LENGTH = 80;
const MAX_CATEGORY_LENGTH = 40;
const DEFAULT_CATEGORY = 'pantry';
/** Upper bound for a day's consumed totals; anything above is a client bug, not a meal. */
const MAX_CONSUMED_VALUE = 50_000;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; message: string };

export interface ConsumedToday {
  calories: number;
  protein: number;
  carbs: number;
  fats: number;
}

export interface MealIdeasInput {
  ingredients: string[];
  consumedToday: ConsumedToday | null;
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function toIsoOrNow(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') {
    const time = new Date(value).getTime();
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return new Date().toISOString();
}

/**
 * Validates the body of PUT /pantry. Unknown fields are dropped; items sharing an
 * ingredientId are merged (quantities summed, capped at MAX_QUANTITY, earliest addedAt kept).
 */
export function validatePantryItems(body: unknown): ValidationResult<PantryItem[]> {
  const rawItems = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(rawItems)) {
    return { ok: false, message: 'items must be an array' };
  }
  if (rawItems.length > MAX_PANTRY_ITEMS) {
    return { ok: false, message: `A pantry can hold at most ${MAX_PANTRY_ITEMS} items` };
  }

  const byId = new Map<string, PantryItem>();

  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i] as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') {
      return { ok: false, message: `items[${i}] must be an object` };
    }

    const ingredientId = trimmedString(raw.ingredientId);
    if (!ingredientId || ingredientId.length > MAX_INGREDIENT_ID_LENGTH) {
      return {
        ok: false,
        message: `items[${i}].ingredientId must be a non-empty string of at most ${MAX_INGREDIENT_ID_LENGTH} characters`,
      };
    }

    const quantity = raw.quantity;
    if (
      typeof quantity !== 'number' ||
      !Number.isInteger(quantity) ||
      quantity < MIN_QUANTITY ||
      quantity > MAX_QUANTITY
    ) {
      return {
        ok: false,
        message: `items[${i}].quantity must be a whole number from ${MIN_QUANTITY} to ${MAX_QUANTITY}`,
      };
    }

    const name = trimmedString(raw.name).slice(0, MAX_NAME_LENGTH) || ingredientId;
    const category = trimmedString(raw.category).slice(0, MAX_CATEGORY_LENGTH) || DEFAULT_CATEGORY;
    const addedAt = toIsoOrNow(raw.addedAt);

    const existing = byId.get(ingredientId);
    if (existing) {
      existing.quantity = Math.min(MAX_QUANTITY, existing.quantity + quantity);
      if (addedAt < existing.addedAt) existing.addedAt = addedAt;
      continue;
    }
    byId.set(ingredientId, { ingredientId, name, category, quantity, addedAt });
  }

  return { ok: true, value: [...byId.values()] };
}

function parseConsumedToday(raw: unknown): ValidationResult<ConsumedToday | null> {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'consumedToday must be an object' };
  }

  const obj = raw as Record<string, unknown>;
  const out: ConsumedToday = { calories: 0, protein: 0, carbs: 0, fats: 0 };
  for (const key of Object.keys(out) as Array<keyof ConsumedToday>) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_CONSUMED_VALUE) {
      return { ok: false, message: `consumedToday.${key} must be a number from 0 to ${MAX_CONSUMED_VALUE}` };
    }
    out[key] = Math.round(value);
  }
  return { ok: true, value: out };
}

/** Validates the body of POST /pantry/meal-ideas. Ingredient names are de-duplicated case-insensitively. */
export function validateMealIdeasBody(body: unknown): ValidationResult<MealIdeasInput> {
  const obj = (body ?? {}) as Record<string, unknown>;

  if (!Array.isArray(obj.ingredients)) {
    return { ok: false, message: 'ingredients must be an array of ingredient names' };
  }
  if (obj.ingredients.length > MAX_MEAL_IDEA_INGREDIENTS) {
    return { ok: false, message: `Send at most ${MAX_MEAL_IDEA_INGREDIENTS} ingredients` };
  }

  const seen = new Set<string>();
  const ingredients: string[] = [];
  for (let i = 0; i < obj.ingredients.length; i++) {
    const name = trimmedString(obj.ingredients[i]);
    if (!name || name.length > MAX_INGREDIENT_NAME_LENGTH) {
      return {
        ok: false,
        message: `ingredients[${i}] must be a non-empty string of at most ${MAX_INGREDIENT_NAME_LENGTH} characters`,
      };
    }
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ingredients.push(name);
  }

  if (ingredients.length === 0) {
    return { ok: false, message: 'Add at least one ingredient to get meal ideas' };
  }

  const consumed = parseConsumedToday(obj.consumedToday);
  if (consumed.ok === false) return consumed;

  return { ok: true, value: { ingredients, consumedToday: consumed.value } };
}

export const MAX_PHOTO_SCAN_INGREDIENT_IDS = 300;
const INGREDIENT_ID_PATTERN = /^[a-z0-9_-]+$/;

export interface PhotoScanInput {
  /** Base64 JPEG/PNG, with or without a data: URL prefix. */
  imageBase64: string;
  /** The app's catalog ids; the model may only answer with these. */
  ingredientIds: string[];
}

/** Validates the body of POST /pantry/scan-photo. The image itself is size-checked by prepareFoodScanBase64. */
export function validatePhotoScanBody(body: unknown): ValidationResult<PhotoScanInput> {
  const obj = (body ?? {}) as Record<string, unknown>;

  const imageBase64 = trimmedString(obj.imageBase64);
  if (!imageBase64) {
    return { ok: false, message: 'imageBase64 must be a non-empty base64 image' };
  }

  if (!Array.isArray(obj.ingredientIds) || obj.ingredientIds.length === 0) {
    return { ok: false, message: 'ingredientIds must be a non-empty array of catalog ids' };
  }
  if (obj.ingredientIds.length > MAX_PHOTO_SCAN_INGREDIENT_IDS) {
    return { ok: false, message: `Send at most ${MAX_PHOTO_SCAN_INGREDIENT_IDS} ingredient ids` };
  }

  const ingredientIds = new Set<string>();
  for (let i = 0; i < obj.ingredientIds.length; i++) {
    const id = trimmedString(obj.ingredientIds[i]);
    if (!id || id.length > MAX_INGREDIENT_ID_LENGTH || !INGREDIENT_ID_PATTERN.test(id)) {
      return {
        ok: false,
        message: `ingredientIds[${i}] must be a lowercase id (a-z, 0-9, _ or -) of at most ${MAX_INGREDIENT_ID_LENGTH} characters`,
      };
    }
    ingredientIds.add(id);
  }

  return { ok: true, value: { imageBase64, ingredientIds: [...ingredientIds] } };
}
