import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildFoodImagePrompt, FOOD_IMAGE_PROMPT_VERSION, sanitizeFoodConceptForPrompt, } from "../services/foodImagePrompt.js";
describe('foodImagePrompt', () => {
    it('pins a prompt version for asset provenance', () => {
        assert.match(FOOD_IMAGE_PROMPT_VERSION, /^v\d+/);
    });
    it('strips unsafe characters from concept names', () => {
        assert.equal(sanitizeFoodConceptForPrompt("Shepherd's Pie!!!"), 'shepherds pie');
        assert.equal(sanitizeFoodConceptForPrompt('  Pizza,  Extra Cheese  '), 'pizza extra cheese');
    });
    it('embeds the concept and the consistency constraints', () => {
        const prompt = buildFoodImagePrompt('tomato soup');
        assert.match(prompt, /tomato soup/);
        assert.match(prompt, /white plate/i);
        assert.match(prompt, /no text/i);
        assert.match(prompt, /1:1/);
    });
    it('falls back when the concept sanitises to empty', () => {
        assert.match(buildFoodImagePrompt('@@@'), /prepared food/);
    });
});
