import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildMealIdeasPrompt, normalizeMealIdea, parseMealIdeasJson } from '../services/pantryMealIdeas.ts';
import { validateMealIdeasBody, validatePantryItems } from '../utils/pantryValidation.ts';

const validIdea = {
  title: 'Spinach & feta omelette',
  description: 'High-protein breakfast or light dinner.',
  ingredientsUsed: ['Egg', 'Spinach'],
  missingIngredients: ['Feta'],
  estimatedMacros: { calories: 320, protein: 24, carbs: 4, fats: 22 },
  prepMinutes: 10,
  steps: ['Whisk the eggs', 'Wilt the spinach', 'Cook and fold'],
};

describe('validatePantryItems', () => {
  it('accepts valid items and drops unknown fields', () => {
    const result = validatePantryItems({
      items: [{ ingredientId: 'egg', name: 'Egg', category: 'dairy-eggs', quantity: 3, addedAt: '2026-09-29T10:00:00.000Z', extra: 'x' }],
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value, [
      { ingredientId: 'egg', name: 'Egg', category: 'dairy-eggs', quantity: 3, addedAt: '2026-09-29T10:00:00.000Z' },
    ]);
  });

  it('accepts an empty pantry', () => {
    assert.deepEqual(validatePantryItems({ items: [] }), { ok: true, value: [] });
  });

  it('rejects a missing items array', () => {
    assert.equal(validatePantryItems({}).ok, false);
    assert.equal(validatePantryItems(null).ok, false);
  });

  it('rejects bad ingredient ids and quantities', () => {
    assert.equal(validatePantryItems({ items: [{ ingredientId: '', quantity: 1 }] }).ok, false);
    assert.equal(validatePantryItems({ items: [{ ingredientId: 'x'.repeat(65), quantity: 1 }] }).ok, false);
    assert.equal(validatePantryItems({ items: [{ ingredientId: 'egg', quantity: 0 }] }).ok, false);
    assert.equal(validatePantryItems({ items: [{ ingredientId: 'egg', quantity: 100 }] }).ok, false);
    assert.equal(validatePantryItems({ items: [{ ingredientId: 'egg', quantity: 1.5 }] }).ok, false);
    assert.equal(validatePantryItems({ items: [{ ingredientId: 'egg', quantity: '3' }] }).ok, false);
  });

  it('rejects more than 200 items', () => {
    const items = Array.from({ length: 201 }, (_, i) => ({ ingredientId: `item-${i}`, quantity: 1 }));
    assert.equal(validatePantryItems({ items }).ok, false);
  });

  it('merges duplicate ingredient ids, capping quantity at 99', () => {
    const result = validatePantryItems({
      items: [
        { ingredientId: 'lime', quantity: 60, addedAt: '2026-09-29T10:00:00.000Z' },
        { ingredientId: 'lime', quantity: 50, addedAt: '2026-09-28T10:00:00.000Z' },
      ],
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.length, 1);
    assert.equal(result.value[0].quantity, 99);
    assert.equal(result.value[0].addedAt, '2026-09-28T10:00:00.000Z');
  });

  it('defaults name, category and addedAt', () => {
    const result = validatePantryItems({ items: [{ ingredientId: 'tofu', quantity: 1, addedAt: 'not a date' }] });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value[0].name, 'tofu');
    assert.equal(result.value[0].category, 'pantry');
    assert.ok(!Number.isNaN(Date.parse(result.value[0].addedAt)));
  });
});

describe('validateMealIdeasBody', () => {
  it('accepts ingredients and optional consumedToday', () => {
    const result = validateMealIdeasBody({
      ingredients: ['Egg', ' Spinach ', 'egg'],
      consumedToday: { calories: 1250.4, protein: 70, carbs: 140, fats: 40 },
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value.ingredients, ['Egg', 'Spinach']);
    assert.deepEqual(result.value.consumedToday, { calories: 1250, protein: 70, carbs: 140, fats: 40 });
  });

  it('treats consumedToday as optional', () => {
    const result = validateMealIdeasBody({ ingredients: ['Egg'] });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.consumedToday, null);
  });

  it('rejects empty, oversized or malformed input', () => {
    assert.equal(validateMealIdeasBody({}).ok, false);
    assert.equal(validateMealIdeasBody({ ingredients: [] }).ok, false);
    assert.equal(validateMealIdeasBody({ ingredients: ['x'.repeat(61)] }).ok, false);
    assert.equal(validateMealIdeasBody({ ingredients: [42] }).ok, false);
    assert.equal(validateMealIdeasBody({ ingredients: Array.from({ length: 61 }, (_, i) => `i${i}`) }).ok, false);
    assert.equal(validateMealIdeasBody({ ingredients: ['Egg'], consumedToday: { protein: -1 } }).ok, false);
    assert.equal(validateMealIdeasBody({ ingredients: ['Egg'], consumedToday: 'lots' }).ok, false);
  });
});

describe('meal idea parsing', () => {
  it('keeps a valid idea', () => {
    assert.deepEqual(normalizeMealIdea(validIdea), validIdea);
  });

  it('drops ideas without a title, macros or steps', () => {
    assert.equal(normalizeMealIdea({ ...validIdea, title: '' }), null);
    assert.equal(normalizeMealIdea({ ...validIdea, estimatedMacros: { calories: -5, protein: 1, carbs: 1, fats: 1 } }), null);
    assert.equal(normalizeMealIdea({ ...validIdea, steps: [] }), null);
  });

  it('parses the ideas array, filtering invalid entries and capping at 5', () => {
    const json = JSON.stringify({ ideas: [validIdea, { title: 'broken' }, validIdea, validIdea, validIdea, validIdea, validIdea] });
    const ideas = parseMealIdeasJson(json);
    assert.equal(ideas.length, 5);
  });

  it('tolerates markdown fences', () => {
    const ideas = parseMealIdeasJson('```json\n' + JSON.stringify({ ideas: [validIdea] }) + '\n```');
    assert.equal(ideas.length, 1);
  });

  it('throws on non-JSON output', () => {
    assert.throws(() => parseMealIdeasJson('sorry, I cannot help'));
  });

  it('includes consumed totals and calorie goal in the prompt', () => {
    const prompt = buildMealIdeasPrompt({
      ingredients: ['Egg', 'Spinach'],
      consumedToday: { calories: 1250, protein: 70, carbs: 140, fats: 40 },
      dailyCalorieTarget: 2200,
    });
    assert.match(prompt, /\["Egg","Spinach"\]/);
    assert.match(prompt, /1250 kcal, 70 g protein/);
    assert.match(prompt, /2200 kcal/);
  });
});
