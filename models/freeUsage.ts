import { randomUUID } from 'crypto';
import { Collection } from 'mongodb';
import { getMongoClient, getMongoDbName } from '../config/mongoClient.ts';

export const FREE_USAGE_COLLECTION = process.env.MONGO_FREE_USAGE_COLLECTION || 'free_usage';

/**
 * Longer than any request can take (Form Coach allows several minutes). A hold left
 * behind by a crash or restart frees itself, so the user doesn't lose their go.
 */
const HOLD_MS = 20 * 60 * 1000;

/**
 * One document per go, with a fixed _id (`user|key|slot`). The unique _id is what
 * stops two requests sent at the same moment from sharing the last go.
 */
interface FreeUsageDocument {
  _id: string;
  userId: string;
  key: string;
  state: 'held' | 'used';
  holdId: string;
  heldUntil?: Date;
  usedAt?: Date;
  /** Only on daily allowances; MongoDB deletes the document after this. */
  expiresAt?: Date;
}

export interface FreeHold {
  id: string;
  holdId: string;
}

function getCollection(): Collection<FreeUsageDocument> {
  return getMongoClient().db(getMongoDbName()).collection<FreeUsageDocument>(FREE_USAGE_COLLECTION);
}

export async function ensureFreeUsageIndexes(): Promise<void> {
  await getCollection().createIndex({ userId: 1, key: 1 });
  await getCollection().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
}

/** Claims a go, or returns null when they are all used or in progress. */
export async function holdFreeUse(
  userId: string,
  key: string,
  limit: number,
  expiresAt?: Date
): Promise<FreeHold | null> {
  const holdId = randomUUID();
  const now = new Date();

  for (let slot = 0; slot < limit; slot++) {
    const id = `${userId}|${key}|${slot}`;
    try {
      // Matches only an abandoned hold; otherwise inserts, which fails if the go is taken.
      await getCollection().updateOne(
        { _id: id, state: 'held', heldUntil: { $lt: now } },
        {
          $set: {
            userId,
            key,
            holdId,
            heldUntil: new Date(now.getTime() + HOLD_MS),
            ...(expiresAt ? { expiresAt } : {}),
          },
        },
        { upsert: true }
      );
      return { id, holdId };
    } catch (error: unknown) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  }
  return null;
}

export async function markFreeUseUsed(hold: FreeHold): Promise<void> {
  await getCollection().updateOne(
    { _id: hold.id, holdId: hold.holdId },
    { $set: { state: 'used', usedAt: new Date() }, $unset: { heldUntil: '' } }
  );
}

export async function releaseFreeUse(hold: FreeHold): Promise<void> {
  await getCollection().deleteOne({ _id: hold.id, holdId: hold.holdId, state: 'held' });
}

export async function countFreeUses(userId: string, key: string): Promise<number> {
  return getCollection().countDocuments({ userId, key, state: 'used' });
}
