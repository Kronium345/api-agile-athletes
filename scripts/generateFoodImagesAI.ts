/**
 * Phase 1 — regenerate the self-hosted food catalog with AI image generation.
 *
 * Default provider is Pollinations (Flux) — free, no API key, ~1 req / 15s.
 * Gemini is optional once billing is enabled on GEMINI_API_KEY.
 *
 *   npm run food-images:ai:sample
 *   npm run food-images:ai
 *   node --import tsx scripts/generateFoodImagesAI.ts --force --only pizza,pasta
 *   node --import tsx scripts/generateFoodImagesAI.ts --provider gemini --limit 3
 *
 * Existing files are skipped so a failed run is recovered by re-running. Pass
 * --force to overwrite. The manifest is always rebuilt from what is on disk.
 *
 * See docs/food-image-ai-generation.md.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { LOCAL_FOOD_IMAGES } from '../services/foodImageAssets.ts';
import {
  buildFoodImagePrompt,
  FOOD_IMAGE_PROMPT_VERSION,
} from '../services/foodImagePrompt.ts';

const OUTPUT_SIZE = 512;
const WEBP_QUALITY = 82;
const GENERATE_CONCURRENCY = 1;
/** Anonymous Pollinations docs: ~1 request / 15s. Stay slightly under that. */
const POLLINATIONS_SPACING_MS = 16_000;
const GEMINI_SPACING_MS = 400;
const USER_AGENT = 'oq-agile-athletes/1.0 (food image catalog generator)';

type Provider = 'pollinations' | 'gemini';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const imagesDir = path.join(repoRoot, 'public', 'food-images');

interface GeneratedMeta {
  file: string;
  concept: string;
  provider: string;
  model: string;
  promptVersion: string;
  generatedAt: string;
}

function slugify(key: string): string {
  return key
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Stable seed so re-runs of the same concept tend toward the same composition. */
function seedForConcept(concept: string): number {
  const hex = createHash('sha256').update(`${FOOD_IMAGE_PROMPT_VERSION}:${concept}`).digest('hex');
  // Pollinations validates seed as a signed 32-bit int (max 2147483647).
  return Number.parseInt(hex.slice(0, 8), 16) & 0x7fffffff;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function parseArgs(argv: string[]): {
  force: boolean;
  limit: number | null;
  only: Set<string> | null;
  provider: Provider | null;
} {
  let force = false;
  let limit: number | null = null;
  let only: Set<string> | null = null;
  let provider: Provider | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') force = true;
    else if (arg === '--limit') {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n > 0) limit = Math.floor(n);
      i += 1;
    } else if (arg.startsWith('--limit=')) {
      const n = Number(arg.slice('--limit='.length));
      if (Number.isFinite(n) && n > 0) limit = Math.floor(n);
    } else if (arg === '--only') {
      only = new Set(
        (argv[i + 1] ?? '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      );
      i += 1;
    } else if (arg.startsWith('--only=')) {
      only = new Set(
        arg
          .slice('--only='.length)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      );
    } else if (arg === '--provider') {
      provider = parseProvider(argv[i + 1] ?? '');
      i += 1;
    } else if (arg.startsWith('--provider=')) {
      provider = parseProvider(arg.slice('--provider='.length));
    }
  }

  return { force, limit, only, provider };
}

function parseProvider(value: string): Provider {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'pollinations' || normalized === 'gemini') return normalized;
  throw new Error(`Unknown provider "${value}". Use pollinations or gemini.`);
}

function resolveProvider(cli: Provider | null): Provider {
  if (cli) return cli;
  const fromEnv = process.env.FOOD_IMAGE_AI_PROVIDER?.trim().toLowerCase();
  if (fromEnv === 'gemini' || fromEnv === 'pollinations') return fromEnv;
  return 'pollinations';
}

function getGeminiApiKey(): string {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) {
    throw new Error('GEMINI_API_KEY is not set. Add it to .env, or use --provider pollinations.');
  }
  return key;
}

function getGeminiModel(): string {
  return (
    process.env.FOOD_IMAGE_AI_MODEL?.trim() ||
    process.env.GEMINI_IMAGE_MODEL?.trim() ||
    'gemini-3.1-flash-image'
  );
}

function getPollinationsModel(): string {
  // image.pollinations.ai currently lists "sana" as the free model; "flux" is
  // accepted as an alias but routes to the same backend.
  return process.env.FOOD_IMAGE_POLLINATIONS_MODEL?.trim() || 'sana';
}

function getTimeoutMs(): number {
  return Number(process.env.FOOD_IMAGE_AI_TIMEOUT_MS || 90_000);
}

interface GenerateResult {
  ok: true;
  bytes: Buffer;
  mimeType: string;
  detail?: string;
}

interface GenerateFailure {
  ok: false;
  status: number;
  message: string;
  /** Gemini free-tier image quota is zero — stop the run. */
  billingBlocked: boolean;
  /** Transient throttle — wait and the next concept may succeed. */
  rateLimited: boolean;
}

async function generateWithPollinations(
  concept: string,
  model: string
): Promise<GenerateResult | GenerateFailure> {
  const prompt = buildFoodImagePrompt(concept);
  const params = new URLSearchParams({
    model,
    width: String(OUTPUT_SIZE),
    height: String(OUTPUT_SIZE),
    seed: String(seedForConcept(concept)),
    nologo: 'true',
    private: 'true',
  });

  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?${params}`;
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), getTimeoutMs());

    try {
      const res = await fetch(url, {
        headers: { Accept: 'image/*', 'User-Agent': USER_AGENT },
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const rateLimited = res.status === 429 || res.status === 503;
        const retryable = rateLimited || res.status >= 500;
        if (retryable && attempt < maxAttempts) {
          await sleep(2_000 * attempt);
          continue;
        }
        return {
          ok: false,
          status: res.status,
          message: body.slice(0, 200) || `HTTP ${res.status}`,
          billingBlocked: false,
          rateLimited,
        };
      }

      const mimeType = res.headers.get('content-type') || 'image/jpeg';
      if (!mimeType.startsWith('image/')) {
        const body = await res.text().catch(() => '');
        return {
          ok: false,
          status: res.status,
          message: `expected image, got ${mimeType}: ${body.slice(0, 120)}`,
          billingBlocked: false,
          rateLimited: false,
        };
      }

      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length < 1_000) {
        if (attempt < maxAttempts) {
          await sleep(2_000 * attempt);
          continue;
        }
        return {
          ok: false,
          status: res.status,
          message: `image too small (${bytes.length} bytes) — likely an error page`,
          billingBlocked: false,
          rateLimited: false,
        };
      }

      return { ok: true, bytes, mimeType };
    } catch (error) {
      if (attempt < maxAttempts) {
        await sleep(2_000 * attempt);
        continue;
      }
      return {
        ok: false,
        status: 0,
        message: (error as Error).message,
        billingBlocked: false,
        rateLimited: /abort/i.test((error as Error).message),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    status: 0,
    message: 'exhausted retries',
    billingBlocked: false,
    rateLimited: false,
  };
}

async function generateWithGemini(
  concept: string,
  model: string,
  apiKey: string
): Promise<GenerateResult | GenerateFailure> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), getTimeoutMs());

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: buildFoodImagePrompt(concept) }] }],
          generationConfig: {
            responseModalities: ['IMAGE'],
            imageConfig: { aspectRatio: '1:1' },
          },
        }),
      }
    );

    const json = (await res.json().catch(() => ({}))) as {
      error?: { message?: string };
      candidates?: Array<{
        content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> };
      }>;
      usageMetadata?: { candidatesTokenCount?: number };
    };

    if (!res.ok || json.error) {
      const message = json.error?.message ?? `HTTP ${res.status}`;
      const billingBlocked =
        res.status === 429 &&
        (/free_tier/i.test(message) || /limit:\s*0/i.test(message) || /quota/i.test(message));

      return {
        ok: false,
        status: res.status,
        message,
        billingBlocked,
        rateLimited: res.status === 429 && !billingBlocked,
      };
    }

    const parts = json.candidates?.[0]?.content?.parts ?? [];
    const inline = parts.find((p) => p.inlineData?.data);
    if (!inline?.inlineData?.data) {
      return {
        ok: false,
        status: 200,
        message: 'response contained no image bytes',
        billingBlocked: false,
        rateLimited: false,
      };
    }

    return {
      ok: true,
      bytes: Buffer.from(inline.inlineData.data, 'base64'),
      mimeType: inline.inlineData.mimeType ?? 'image/png',
      detail: `tokens=${json.usageMetadata?.candidatesTokenCount ?? '?'}`,
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      message: (error as Error).message,
      billingBlocked: false,
      rateLimited: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;

  async function worker(): Promise<void> {
    while (index < items.length) {
      const current = index;
      index += 1;
      results[current] = await fn(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function writeManifest(conceptsOnDisk: string[]): Promise<void> {
  const body = conceptsOnDisk
    .slice()
    .sort((a, b) => a.localeCompare(b))
    .map((key) => `  '${key.replace(/'/g, "\\'")}': '/food-images/${slugify(key)}.webp',`)
    .join('\n');

  const module = `/**
 * Self-hosted food thumbnails, keyed by food concept.
 *
 * GENERATED FILE — do not edit by hand. Rebuild with:
 *   node --import tsx scripts/buildFoodImageAssets.ts
 *   node --import tsx scripts/generateFoodImagesAI.ts
 *
 * Paths are served by express.static from public/food-images. They are returned to
 * clients as-is; the app resolves relative paths against SERVER_URL.
 *
 * Attribution / provenance lives in public/food-images/credits.json (Wikimedia) or
 * public/food-images/generated.json (AI).
 *
 * Generated ${new Date().toISOString().slice(0, 10)} with ${conceptsOnDisk.length} concepts.
 */
export const LOCAL_FOOD_IMAGES: Record<string, string> = {
${body}
};

/** Longest keys first so "brown rice" wins over "rice" during substring matching. */
export const LOCAL_FOOD_KEYS_BY_SPECIFICITY: string[] = Object.keys(LOCAL_FOOD_IMAGES).sort(
  (a, b) => b.length - a.length
);
`;

  await writeFile(path.join(repoRoot, 'services', 'foodImageAssets.ts'), module, 'utf8');
}

async function main(): Promise<void> {
  const { force, limit, only, provider: cliProvider } = parseArgs(process.argv.slice(2));
  const provider = resolveProvider(cliProvider);
  const model = provider === 'gemini' ? getGeminiModel() : getPollinationsModel();
  const geminiKey = provider === 'gemini' ? getGeminiApiKey() : '';
  const spacingMs = provider === 'pollinations' ? POLLINATIONS_SPACING_MS : GEMINI_SPACING_MS;

  await mkdir(imagesDir, { recursive: true });

  let concepts = Object.keys(LOCAL_FOOD_IMAGES).sort();
  if (only?.size) {
    concepts = concepts.filter((key) => only.has(key));
    const missing = [...only].filter((key) => !LOCAL_FOOD_IMAGES[key]);
    if (missing.length) {
      console.log(`WARNING: --only names not in catalog: ${missing.join(', ')}`);
    }
  }
  if (limit != null) concepts = concepts.slice(0, limit);

  const estMinutes =
    provider === 'pollinations' ? Math.ceil((concepts.length * spacingMs) / 60_000) : null;

  console.log(`Phase 1 AI food images`);
  console.log(`  provider:   ${provider}`);
  console.log(`  model:      ${model}`);
  console.log(`  prompt:     ${FOOD_IMAGE_PROMPT_VERSION}`);
  console.log(`  concepts:   ${concepts.length}${force ? ' (force overwrite)' : ' (skip existing)'}`);
  if (estMinutes != null && concepts.length > 1) {
    console.log(`  pacing:     ~${spacingMs / 1000}s between calls (~${estMinutes} min if all generate)`);
  }
  console.log(`  output:     ${imagesDir}`);
  console.log('');

  let generated = 0;
  let reused = 0;
  let failed = 0;
  const meta: GeneratedMeta[] = [];
  let stopRun = false;

  await mapWithConcurrency(concepts, GENERATE_CONCURRENCY, async (concept, index) => {
    if (stopRun) return;

    const slug = slugify(concept);
    const outPath = path.join(imagesDir, `${slug}.webp`);

    if (!force && (await fileExists(outPath))) {
      reused += 1;
      return;
    }

    process.stdout.write(`[${index + 1}/${concepts.length}] ${concept} ... `);
    const result =
      provider === 'pollinations'
        ? await generateWithPollinations(concept, model)
        : await generateWithGemini(concept, model, geminiKey);

    if (result.ok === false) {
      failed += 1;
      console.log(`FAIL HTTP ${result.status}: ${result.message.slice(0, 120)}`);
      if (result.billingBlocked) {
        stopRun = true;
        console.log('');
        console.log('STOPPED: Gemini image quota is zero on the free tier.');
        console.log('Use the default provider instead:  --provider pollinations');
        console.log('Or enable billing — docs/food-image-ai-generation.md → "Enabling billing".');
      } else if (result.rateLimited) {
        console.log(`  (rate limited — waiting ${Math.round(spacingMs / 1000)}s before next)`);
        await sleep(spacingMs);
      }
      return;
    }

    // result is GenerateResult from here (ok === true).
    try {
      await sharp(result.bytes)
        .resize(OUTPUT_SIZE, OUTPUT_SIZE, { fit: 'cover', position: 'centre' })
        .webp({ quality: WEBP_QUALITY })
        .toFile(outPath);

      generated += 1;
      meta.push({
        file: `${slug}.webp`,
        concept,
        provider,
        model,
        promptVersion: FOOD_IMAGE_PROMPT_VERSION,
        generatedAt: new Date().toISOString(),
      });
      console.log(`OK ${(result.bytes.length / 1024).toFixed(0)}KB${result.detail ? ` ${result.detail}` : ''}`);
    } catch (error) {
      failed += 1;
      console.log(`convert failed: ${(error as Error).message}`);
    }

    // Pace after successes too — Pollinations anonymous tier is ~1 / 15s.
    if (index < concepts.length - 1) await sleep(spacingMs);
  });

  const onDiskSlugs = new Set(
    (await readdir(imagesDir))
      .filter((name) => name.endsWith('.webp'))
      .map((name) => name.replace(/\.webp$/, ''))
  );
  const conceptsOnDisk = Object.keys(LOCAL_FOOD_IMAGES)
    .filter((key) => onDiskSlugs.has(slugify(key)))
    .sort();

  await writeManifest(conceptsOnDisk);

  let priorGenerated: GeneratedMeta[] = [];
  try {
    const existing = JSON.parse(await readFile(path.join(imagesDir, 'generated.json'), 'utf8')) as {
      images?: GeneratedMeta[];
    };
    priorGenerated = (existing.images ?? []).filter(
      (row) => row.generatedAt && !meta.some((m) => m.concept === row.concept)
    );
  } catch {
    // First run or empty file.
  }

  await writeFile(
    path.join(imagesDir, 'generated.json'),
    `${JSON.stringify(
      {
        note: 'AI-generated food thumbnails. Not photographs; see promptVersion. Default provider is Pollinations (free).',
        promptVersion: FOOD_IMAGE_PROMPT_VERSION,
        lastProvider: provider,
        lastModel: model,
        generated: new Date().toISOString().slice(0, 10),
        images: [...priorGenerated, ...meta].sort((a, b) => a.concept.localeCompare(b.concept)),
      },
      null,
      2
    )}\n`,
    'utf8'
  );

  console.log('');
  console.log(`Done. generated=${generated} reused=${reused} failed=${failed} on_disk=${conceptsOnDisk.length}`);
  console.log('Wrote services/foodImageAssets.ts');
  console.log('Wrote public/food-images/generated.json');

  if (stopRun) process.exitCode = 2;
  else if (failed > 0 && generated === 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
