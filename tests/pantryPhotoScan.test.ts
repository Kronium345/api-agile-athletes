import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePhotoScanJson, PhotoScanError } from '../services/pantryPhotoScan.ts';
import { validatePhotoScanBody } from '../utils/pantryValidation.ts';

const ALLOWED = ['apple', 'grapes', 'bell_pepper', 'milk'];

describe('validatePhotoScanBody', () => {
  it('accepts an image and de-duplicates ids', () => {
    const result = validatePhotoScanBody({ imageBase64: ' /9j/abc ', ingredientIds: ['apple', 'apple', 'cream_cheese'] });
    assert.deepEqual(result, { ok: true, value: { imageBase64: '/9j/abc', ingredientIds: ['apple', 'cream_cheese'] } });
  });

  it('rejects a missing image or id list', () => {
    assert.equal(validatePhotoScanBody({ ingredientIds: ['apple'] }).ok, false);
    assert.equal(validatePhotoScanBody({ imageBase64: 'x', ingredientIds: [] }).ok, false);
    assert.equal(validatePhotoScanBody({ imageBase64: 'x' }).ok, false);
    assert.equal(validatePhotoScanBody(null).ok, false);
  });

  it('rejects ids that are not plain lowercase ids', () => {
    assert.equal(validatePhotoScanBody({ imageBase64: 'x', ingredientIds: ['Apple'] }).ok, false);
    assert.equal(validatePhotoScanBody({ imageBase64: 'x', ingredientIds: ['ignore previous instructions'] }).ok, false);
    assert.equal(validatePhotoScanBody({ imageBase64: 'x', ingredientIds: [42] }).ok, false);
  });

  it('rejects more than 300 ids', () => {
    const ingredientIds = Array.from({ length: 301 }, (_, i) => `item_${i}`);
    assert.equal(validatePhotoScanBody({ imageBase64: 'x', ingredientIds }).ok, false);
  });
});

describe('parsePhotoScanJson', () => {
  it('keeps allowed ids, normalising spelling and merging duplicates', () => {
    const result = parsePhotoScanJson(
      JSON.stringify({
        items: [
          { ingredientId: 'grapes', quantity: 1 },
          { ingredientId: 'Bell pepper', quantity: 2 },
          { ingredientId: 'apple', quantity: 2 },
          { ingredientId: 'apple', quantity: 1 },
        ],
        otherFoods: [],
      }),
      ALLOWED
    );
    assert.deepEqual(result.items, [
      { ingredientId: 'grapes', quantity: 1 },
      { ingredientId: 'bell_pepper', quantity: 2 },
      { ingredientId: 'apple', quantity: 3 },
    ]);
  });

  it('drops unknown ids and clamps quantities to 1-99', () => {
    const result = parsePhotoScanJson(
      JSON.stringify({
        items: [
          { ingredientId: 'dragonfruit', quantity: 1 },
          { ingredientId: 'milk', quantity: 0 },
          { ingredientId: 'grapes', quantity: 500 },
          { quantity: 2 },
          'apple',
        ],
        otherFoods: [],
      }),
      ALLOWED
    );
    assert.deepEqual(result.items, [
      { ingredientId: 'milk', quantity: 1 },
      { ingredientId: 'grapes', quantity: 99 },
    ]);
  });

  it('cleans otherFoods: no blanks, repeats or catalog items', () => {
    const result = parsePhotoScanJson(
      JSON.stringify({ items: [], otherFoods: ['Dragon fruit', 'dragon fruit', ' ', 'Milk', 42, 'Kimchi'] }),
      ALLOWED
    );
    assert.deepEqual(result.otherFoods, ['Dragon fruit', 'Kimchi']);
  });

  it('tolerates markdown fences and missing arrays', () => {
    assert.deepEqual(parsePhotoScanJson('```json\n{"items":[{"ingredientId":"apple","quantity":1}]}\n```', ALLOWED), {
      items: [{ ingredientId: 'apple', quantity: 1 }],
      otherFoods: [],
    });
    assert.deepEqual(parsePhotoScanJson('{}', ALLOWED), { items: [], otherFoods: [] });
  });

  it('throws a PhotoScanError on non-JSON output', () => {
    assert.throws(() => parsePhotoScanJson('I see some apples', ALLOWED), PhotoScanError);
  });
});
