# Food images via Gemini image generation — plan

Status: **Phase 1 script shipped.** Default provider is **Pollinations (Flux, free)**.
Gemini remains optional once billing is enabled.

Food thumbnails today come from a self-hosted curated catalog (312 concepts in
`public/food-images`, matched offline by `services/foodImageResolver.ts`). This
document covers replacing the *source* of those images with Gemini generation, and
optionally extending to per-name images for the long tail.

Background on the current system: `services/foodImageResolver.ts` (live path) and
`services/foodImageService.ts` (retired remote lookup, kept for `/foodScan/image`).

Search result limits (cost + UX): API default **6**, hard max **10**
(`routes/foodScan.ts` + client `services/foodApi.ts`). That slows how fast new
names enter any future generation queue; permanent caching is what makes spend
one-time.

## Free APIs considered (before paying for Gemini)

None of these give unique-per-USDA-row images for free. Evaluated against our
architecture (name → concept → self-hosted URL, nutrition already from FitVete):

| Source | Cost | Fit | Verdict |
| --- | --- | --- | --- |
| **Open Food Facts** | Free, no key | Branded/barcode product photos (CC BY-SA) | Keep for a later *branded* path. Useless for generic USDA rows like `pizza, thin crust`. |
| **Foodish** | Free, no key | Random photo from ~15 dish categories | Fine as a catalog *seed* for categories like pizza/biryani. Not name→image. |
| **TheMealDB** | Free test key `1` (supporter key needed for App Store) | ~300 recipe meals with photos | Thin coverage; production licence needs paying. Not USDA mapping. |
| **Spoonacular** | Free tier ~150 req/day | Recipes/ingredients, some images | Rate-limited; not a catalog. |
| **Unsplash / Pexels** | Free with attribution | Keyword stock search | Same ambiguity as Wikimedia (`liver`, `back`). |
| **Wikimedia** | Free | Already tried at runtime | Retired from the search path for correctness reasons. |

**Honest takeaway:** stock/food DBs can seed a catalog or serve branded products
later; they cannot cheaply solve unique-per-USDA-row. For AI generation without
paying: use **Pollinations Flux** (default in Phase 1). For higher consistency once
you are ready to pay: Gemini offline + permanent cache.

## Free AI image generation (Pollinations)

Verified live (Sept 2026): anonymous `GET https://image.pollinations.ai/prompt/...`
returned food thumbnails with no API key. The free model list currently exposes
`sana` (default); `flux` is accepted as an alias to the same backend. Seeds must
be ≤ 2147483647 (signed int32).

| Tier | Approx rate | Notes |
| --- | --- | --- |
| Anonymous | ~1 image / 15s | May watermark; no SLA |
| Free registration | Faster; less watermark | Still $0 |

At ~16s pacing, regenerating all **312** concepts is roughly **~80 minutes**. The
script skips existing files, so you can stop and resume.

```bash
npm run food-images:ai:sample          # pizza, pasta, apple (force)
npm run food-images:ai -- --force      # full catalog via Pollinations
npm run food-images:ai:gemini -- --limit 3 --force   # needs billing
```

Caveats: no uptime SLA; check Pollinations ToS for commercial/app-store use before
shipping generated assets at scale; quality/consistency can trail paid Gemini.

## Why

Nutrition providers (FitVete, USDA) return no imagery, and their names are
category-first with heavy qualifiers. The curated catalog maps a name to a *visual
concept*, so many rows deliberately share one thumbnail:

```
pizza rolls                    ─┐
pizza, cheese, stuffed crust    ├──>  pizza  ──>  /food-images/pizza.webp
pizza, no cheese, thin crust    │
pizza with extra meat, thin ────┘
```

That is correct and reliable, but a search for "pizza" shows the same picture many
times. Generation is the only approach that can give a distinct image per row,
because it does not depend on a photo of that exact variant existing on the web.

Caveat to decide deliberately: differences between generated variants are
**invented by the model**, not derived from the food data. For a decorative
thumbnail that is probably acceptable, but it is a different honesty posture from
"this is a photograph of pasta".

## Enabling billing

Verified against the live key (Sept 2026). Image models **are** enabled — seven are
visible, all supporting `generateContent` and `batchGenerateContent`:

```
gemini-3.1-flash-image          gemini-3-pro-image
gemini-3.1-flash-lite-image     nano-banana-pro-preview
gemini-2.5-flash-image          (+ two -preview variants)
```

But every generation returns HTTP 429:

```
quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier
metric:  generativelanguage.googleapis.com/generate_content_free_tier_requests
limit:   0
```

`limit: 0` means the free tier grants *no* image quota. Retrying never helps.

### Steps

1. Open [Google AI Studio](https://aistudio.google.com/) (same account as `GEMINI_API_KEY`).
2. Open **API keys** and note which Google Cloud project the key belongs to.
3. In [Google Cloud Console](https://console.cloud.google.com/) → that project →
   **Billing** → link a billing account (or create one).
4. Confirm the [Gemini API](https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com)
   is enabled for the project.
5. Check quotas at [AI Studio rate limits](https://ai.google.dev/gemini-api/docs/rate-limits)
   / [ai.dev/rate-limit](https://ai.dev/rate-limit) — image models should no longer
   show free-tier `limit: 0`.
6. Smoke-test from the API repo:

```bash
npm run food-images:ai:sample
```

You should see three concepts write `.webp` files under `public/food-images/`.
If you still get 429 with `free_tier` / `limit: 0`, the key is still on a free
project — create a new key on the billed project and update `.env`.

### Cost side-effects of enabling billing

- Existing food-vision scans on `gemini-3.5-flash` become billable (recurring).
- Paid tier: Google does **not** use prompts/images to improve products (free tier does).
- Phase 1 full catalog (~312 images at ~$0.045, or ~half in batch): roughly **$7–14** one-off.

## Running Phase 1 (shipped)

```bash
# Free default (Pollinations) — three concepts, overwrite
npm run food-images:ai:sample

# Full catalog overwrite via Pollinations (~80 min at 16s pacing)
npm run food-images:ai -- --force

# Resume: only generate missing files
npm run food-images:ai

# Specific concepts
node --import tsx scripts/generateFoodImagesAI.ts --force --only "pizza,pasta,tomato soup"

# Gemini (requires billing)
npm run food-images:ai:gemini -- --limit 3 --force
```

Env overrides: `FOOD_IMAGE_AI_PROVIDER=pollinations|gemini`,
`FOOD_IMAGE_POLLINATIONS_MODEL=sana`, `FOOD_IMAGE_AI_MODEL=...`.

Script: `scripts/generateFoodImagesAI.ts`  
Prompt: `services/foodImagePrompt.ts` (`FOOD_IMAGE_PROMPT_VERSION`)  
Outputs: `public/food-images/<slug>.webp`, `generated.json`, regenerates
`services/foodImageAssets.ts`.

Commit new assets before deploying to Render (ephemeral disk).

## Pricing

Imagen 4 was discontinued in Aug 2026; generation now runs through the Nano Banana
(Gemini 3) family, billed per output token.

| Model | 512px | 1K | Batch mode |
| --- | --- | --- | --- |
| `gemini-3.1-flash-image` | $0.045 | $0.067 | ~half |
| `gemini-3.1-flash-lite-image` | — | $0.0336 | ~half |

Thumbnails render at roughly 48px and are stored at 512px, so 512px is ample.

## Phase 1 — offline batch regeneration

**No runtime search-path changes.** One script; the resolver and every route stay
untouched aside from the search result limit (6 / max 10).

```
concept list
    │
    ▼
fixed prompt template  ──>  gemini-3.1-flash-image (generateContent)
    │
    ▼
sharp: 512x512 cover, webp q82
    │
    ▼
public/food-images/<slug>.webp
    │
    ▼
services/foodImageAssets.ts   (same manifest format as today)
```

New files: `scripts/generateFoodImagesAI.ts`, `services/foodImagePrompt.ts`.
Resumable (skip existing unless `--force`), concurrency 1, stops cleanly on
free-tier 429 with a pointer back to this doc.

`public/food-images/generated.json` records model, prompt version and date.
Self-generated images end the Wikimedia CC BY-SA obligation for replaced files.

Assets stay **committed to git** — Render's filesystem is ephemeral.

**Cost: ~$7–14 for all 312** (lower if Batch API is wired later).

**Value beyond cost:** one template means consistent lighting, framing and
background across the whole catalog. It also decouples the catalog from Wikipedia
article availability.

## Phase 2 — per-name generation for collapsed families

Only build this if Phase 1 plus a few hand-added concepts is not enough.

### The trigger is collapse, not miss

A naive "generate when the catalog has no match" design **would not fix the pizza
screen**, because every one of those rows resolves *successfully* to `pizza`. They
are catalog hits.

The right signal is **collapse**: when many distinct food names resolve to the same
`imageKey`, those names are the ones that need their own image. This is directly
measurable from the resolver and targets spend where the UI looks repetitive.

### Flow

1. **Telemetry.** Record `{ normalizedName, imageKey, seenCount, lastSeen, status }`
   in a new Mongo collection. No TTL, unlike `food_image_cache` — this is a work
   queue, not a cache. A name becomes a candidate when its `imageKey` is shared by
   several other distinct names users actually saw, ranked by view count.
2. **Scheduled backfill.** `/workflow/food-image-backfill`, mounted beside the four
   existing `@upstash/workflow` endpoints in `routes/workflow.ts` and guarded by the
   same `workflowTriggerAuth`. Each run takes the top N candidates. Nothing happens
   inside a user request, so **search latency is unchanged**.
3. **Storage.** R2 (already configured: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
   `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`). Object keys hashed from
   `(normalizedName + promptVersion + model)`, mirroring both
   `buildTrainerVideoStorageKey` and the `LOOKUP_VERSION` idea in
   `foodImageService.ts`: re-runs are idempotent, and bumping the prompt version is
   a deliberate, traceable regeneration. `R2_PUBLIC_BASE_URL` is unset, so stream
   these through the API like `/foodScan/image` already does rather than making the
   bucket public — 34 KB with a 7-day cache makes the egress negligible and keeps
   one origin for the client.
4. **Resolver tier 0.** Check the generated map (in-process memo backed by Mongo)
   *before* the curated catalog. Miss falls through to today's
   exact → parent → category → null.

The client needs **no changes** in either phase: `sanitizeImageUrl` in
`services/foodApi.ts` already handles relative paths and absolute HTTPS URLs, and
`FoodThumbnail` already falls back to a placeholder.

### Cost control

Spend scales with distinct food names, not users, and the FitVete long tail is
large. Three bounds, all defaulting to off/conservative:

| Variable | Purpose |
| --- | --- |
| `FOOD_IMAGE_AI_ENABLED` | Kill switch, default `false` |
| `FOOD_IMAGE_AI_MIN_HITS` | Only generate for names seen more than once |
| `FOOD_IMAGE_AI_MAX_PER_RUN` | Ceiling per workflow run (50 ≈ $2.25) |
| `FOOD_IMAGE_AI_MODEL` | Pin the model, as `GEMINI_MODEL` already does |

Covering the ~20 most-collapsed families at roughly 30 rows each is about
**600 images ≈ $27 one-off**, then near-zero as the queue drains.

### Two safeguards to build in

**Quality gate via the vision model we already have.** Generated images are
unreviewed by definition. Before publishing, feed the image back through
`services/geminiFoodVision.ts` and ask whether it depicts the named food. Costs one
small extra call and catches obvious failures automatically. Anything failing
verification stays unpublished and the placeholder shows — the same graceful
degradation as today.

**Prompt injection hygiene.** Food names come from a third-party API. Sanitize and
inject into a fixed template with a length cap rather than concatenating freely.

## What stays untouched

- `services/foodImageResolver.ts` tier logic and resolver tests
- The curated 312 as the instant default (until you overwrite WebPs with `--force`)
- `GET /foodScan/image` and the retired lookup in `services/foodImageService.ts`
- Client image rendering (`FoodThumbnail`, `sanitizeImageUrl`) — only the search
  default limit changed (8→6)

## Alternatives considered and rejected

| Approach | Why not |
| --- | --- |
| Runtime generation inside `/foodScan/search` | 2–10 s per image × 8 results per query. Non-viable. |
| Wikimedia lead-image lookup per request | Retired. Name→photo is ambiguous: "liver" found anatomy, "chicken back" a human back, "chinese restaurant" an interior. |
| Edamam Food Database | ~$14/mo, caching restrictions, and many variants still share one food entity. |
| Open Food Facts | Good for **branded/barcoded** products, weak for generic USDA rows. Worth revisiting when packaged foods are supported. |
| Hand-sourcing licensed photos | Best visual result, but sourcing and licensing cost per image does not scale. |

## Open decisions

1. Is model-invented variation between rows (thin vs thick crust) acceptable for a
   nutrition app?
2. Phase 2 tier-0 scope: generated-first for *everything* (max uniqueness, max
   spend), or only for collapsed families and misses (targeted)?
3. Whether the `gemini-3.5-flash` paid rate against current scan volume justifies
   enabling billing at all.
