/**
 * Send a “what's new” release email to subscribed MongoDB users.
 *
 * Examples:
 *   npm run email:release -- --dry-run
 *   npm run email:release -- --dry-run --limit 5
 *   npm run email:release -- --to you@example.com
 *   npm run email:release -- --version 1.4.0
 *   npm run email:release -- --version 1.4.0 --limit 50
 *
 * Respects emailSubscription !== false. Uses EMAIL_* and optional store URLs from .env.
 */
import 'dotenv/config';
import { connectToMongo, getMongoClient, getMongoDbName } from '../config/mongoClient.ts';
import { isEmailConfigured } from '../config/nodemailer.ts';
import {
  DEFAULT_RELEASE_FEATURES,
  sendReleaseEmail,
} from '../utils/releaseEmail.ts';
import { getDisplayName } from '../utils/userDisplay.ts';

type CliOptions = {
  dryRun: boolean;
  limit: number | null;
  to: string | null;
  version: string | null;
  delayMs: number;
};

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    dryRun: false,
    limit: null,
    to: null,
    version: null,
    delayMs: 400,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--limit') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 1) throw new Error('--limit must be a positive number');
      opts.limit = Math.floor(n);
    } else if (arg === '--to') {
      opts.to = argv[++i]?.trim() || null;
      if (!opts.to) throw new Error('--to requires an email address');
    } else if (arg === '--version') {
      opts.version = argv[++i]?.trim() || null;
    } else if (arg === '--delay-ms') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) throw new Error('--delay-ms must be >= 0');
      opts.delayMs = Math.floor(n);
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: npm run email:release -- [options]

Options:
  --dry-run       List recipients only; do not send
  --limit N       Cap how many users to process
  --to EMAIL      Send only to this address (preview / smoke test)
  --version X.Y.Z Included in subject line
  --delay-ms N    Pause between sends (default 400)
`);
      process.exit(0);
    }
  }

  return opts;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Recipient {
  email: string;
  name: string;
  userId?: string;
}

async function loadSubscribedRecipients(limit: number | null): Promise<Recipient[]> {
  const col = getMongoClient()
    .db(getMongoDbName())
    .collection('users');

  const filter = {
    email: { $exists: true, $type: 'string', $ne: '' },
    emailSubscription: { $ne: false },
  };

  const cursor = col
    .find(filter, {
      projection: {
        email: 1,
        name: 1,
        firstName: 1,
        username: 1,
        userId: 1,
        emailSubscription: 1,
      },
    })
    .sort({ createdAt: 1 });

  if (limit) cursor.limit(limit);

  const docs = await cursor.toArray();
  const recipients: Recipient[] = [];
  const seen = new Set<string>();

  for (const doc of docs) {
    const email = String(doc.email || '')
      .toLowerCase()
      .trim();
    if (!email || !email.includes('@') || seen.has(email)) continue;
    seen.add(email);
    recipients.push({
      email,
      name: getDisplayName(doc as { name?: string; firstName?: string; username?: string }),
      userId: typeof doc.userId === 'string' ? doc.userId : undefined,
    });
  }

  return recipients;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  console.log('[email:release] features:', DEFAULT_RELEASE_FEATURES.map((f) => f.title).join(', '));
  console.log('[email:release] options:', {
    dryRun: opts.dryRun,
    limit: opts.limit,
    to: opts.to,
    version: opts.version,
    delayMs: opts.delayMs,
  });

  if (!opts.dryRun && !isEmailConfigured()) {
    console.error('[email:release] EMAIL_USER and EMAIL_APP_PASSWORD are required to send');
    process.exit(1);
  }

  let recipients: Recipient[];

  if (opts.to) {
    recipients = [{ email: opts.to.toLowerCase(), name: 'there' }];
    console.log('[email:release] single-recipient mode — skipping Mongo query');
  } else {
    await connectToMongo();
    recipients = await loadSubscribedRecipients(opts.limit);
    console.log(`[email:release] subscribed recipients: ${recipients.length}`);
  }

  if (recipients.length === 0) {
    console.log('[email:release] nothing to send');
    process.exit(0);
  }

  if (opts.dryRun) {
    console.log('[email:release] DRY RUN — would send to:');
    for (const r of recipients.slice(0, 25)) {
      console.log(`  - ${r.email} (${r.name})`);
    }
    if (recipients.length > 25) {
      console.log(`  … and ${recipients.length - 25} more`);
    }
    process.exit(0);
  }

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const r of recipients) {
    try {
      const result = await sendReleaseEmail({
        to: r.email,
        userName: r.name,
        version: opts.version || undefined,
      });
      if (result.skipped) skipped += 1;
      else if (result.success) sent += 1;
      else failed += 1;
    } catch (err: unknown) {
      failed += 1;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[email:release] failed → ${r.email}:`, message);
    }

    if (opts.delayMs > 0) await sleep(opts.delayMs);
  }

  console.log('[email:release] done', { sent, failed, skipped, total: recipients.length });
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[email:release] Failed:', err);
  process.exit(1);
});
