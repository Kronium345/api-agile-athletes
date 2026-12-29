import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeArea, parseCoordinates, resolveLocation } from '../utils/geocode.ts';
import { clientToday } from '../utils/stepDates.ts';

test('coordinates resolve anywhere without a postcode lookup', async () => {
  assert.deepEqual(
    await resolveLocation({ postcode: 'Lagos, Nigeria', latitude: 6.45, longitude: 3.39 }),
    { lat: 6.45, lng: 3.39, postcode: 'Lagos, Nigeria' }
  );
  assert.deepEqual(
    await resolveLocation({ latitude: '-33.87', longitude: '151.21' }),
    { lat: -33.87, lng: 151.21, postcode: '' }
  );
});

test('an area outside the UK without coordinates is unresolved, not guessed', async () => {
  for (const postcode of ['90210', '1012 AB', 'K1A 0B1', 'Berlin, Germany', '']) {
    assert.equal(await resolveLocation({ postcode }), null);
  }
});

test('invalid coordinates are rejected; zero is valid', () => {
  assert.equal(parseCoordinates(undefined, undefined), null);
  assert.equal(parseCoordinates(null, null), null);
  assert.equal(parseCoordinates('', ''), null);
  assert.equal(parseCoordinates(91, 0), null);
  assert.equal(parseCoordinates('abc', 10), null);
  assert.deepEqual(parseCoordinates(0, 0), { lat: 0, lng: 0 });
});

test('only UK postcodes are upper-cased', () => {
  assert.equal(normalizeArea(' e1  6an '), 'E1 6AN');
  assert.equal(normalizeArea('10115 Berlin, Germany'), '10115 Berlin, Germany');
});

test('leaderboard accepts a local date within a day of UTC', () => {
  assert.equal(clientToday('2026-12-30', '2026-12-29'), '2026-12-30');
  assert.equal(clientToday('2026-12-28', '2026-12-29'), '2026-12-28');
  assert.equal(clientToday('2026-12-31', '2026-12-29'), '2026-12-29');
  assert.equal(clientToday(undefined, '2026-12-29'), '2026-12-29');
});
