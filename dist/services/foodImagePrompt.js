/**
 * Prompt used to generate a consistent food-thumbnail look for one catalog concept.
 *
 * Kept in its own module so the offline generator and unit tests share one source of
 * truth, and so a future Phase 2 backfill can reuse the same wording.
 */
/** Bumped when the prompt text changes so generated assets can be traced. */
export const FOOD_IMAGE_PROMPT_VERSION = 'v1';
/**
 * Sanitises a concept name before it is embedded in a prompt.
 * Names come from our own catalog today, but Phase 2 will feed FitVete strings in.
 */
export function sanitizeFoodConceptForPrompt(concept) {
    return concept
        .toLowerCase()
        // Drop apostrophes so "shepherd's pie" stays two words, matching the catalog key.
        .replace(/['\u2019]/g, '')
        .replace(/[^a-z0-9\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
}
/**
 * Builds the text prompt for one concept.
 *
 * The constraints (top-down, white plate, neutral background, no text) are what make
 * the catalog look intentional rather than like a pile of stock photos.
 */
export function buildFoodImagePrompt(concept) {
    const food = sanitizeFoodConceptForPrompt(concept) || 'prepared food';
    return [
        `A single appetising serving of ${food} on a plain white plate,`,
        'centred in the frame, shot from directly above,',
        'soft even studio lighting, plain light-grey seamless background,',
        'no text, no watermark, no logo, no hands, no cutlery, no packaging,',
        'photorealistic food photography, square 1:1 composition.',
    ].join(' ');
}
