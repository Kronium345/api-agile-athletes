/**
 * Remove the demo PT listings the old startup seeder created.
 *
 * Seeded coaches are indistinguishable from real ones in the app — published,
 * verified, priced — so any database that ever ran the seeder needs them gone
 * before real members browse it. Matches `authProvider: 'seed'` and
 * `@example.local` users (how the seeder tagged them).
 *
 * Run: npm run purge:trainers          (dry run, prints what it would delete)
 *      npm run purge:trainers -- --yes (actually delete)
 */
import 'dotenv/config';
import { connectToMongo, getMongoClient, getMongoDbName } from '../config/mongoClient.ts';

async function main() {
  const commit = process.argv.includes('--yes');
  await connectToMongo();

  const db = getMongoClient().db(getMongoDbName());
  const seedUsers = await db
    .collection('users')
    .find({
      $or: [{ authProvider: 'seed' }, { email: /@example\.local$/i }],
    })
    .toArray();
  const seedUserIds = seedUsers.map((u) => u.userId as string);

  const seedTrainers = seedUserIds.length
    ? await db
        .collection('trainer_profiles')
        .find({ userId: { $in: seedUserIds } })
        .toArray()
    : [];
  const seedTrainerIds = seedTrainers.map((t) => t.trainerId as string);

  console.log('[purge] seed users found:', seedUsers.length);
  console.log('[purge] seed trainer profiles found:', seedTrainers.length);
  for (const t of seedTrainers) {
    console.log(`  - ${t.displayName} (${t.trainerId}) @ ${t.gymName}`);
  }

  if (!commit) {
    console.log('[purge] dry run — re-run with --yes to delete');
    process.exit(0);
  }

  const slots = seedTrainerIds.length
    ? await db.collection('booking_slots').deleteMany({ trainerId: { $in: seedTrainerIds } })
    : { deletedCount: 0 };
  const reviews = seedTrainerIds.length
    ? await db.collection('trainer_reviews').deleteMany({ trainerId: { $in: seedTrainerIds } })
    : { deletedCount: 0 };
  const profiles = seedTrainerIds.length
    ? await db
        .collection('trainer_profiles')
        .deleteMany({ trainerId: { $in: seedTrainerIds } })
    : { deletedCount: 0 };
  const users = seedUserIds.length
    ? await db.collection('users').deleteMany({ userId: { $in: seedUserIds } })
    : { deletedCount: 0 };

  console.log('[purge] done:', {
    profiles: profiles.deletedCount,
    users: users.deletedCount,
    slots: slots.deletedCount,
    reviews: reviews.deletedCount,
  });
  process.exit(0);
}

main().catch((err) => {
  console.error('[purge] failed:', err);
  process.exit(1);
});
