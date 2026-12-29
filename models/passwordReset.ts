import { createHmac, randomInt, timingSafeEqual } from 'crypto';
import type { Collection } from 'mongodb';
import { getMongoClient, getMongoDbName } from '../config/mongoClient.ts';

export const PASSWORD_RESET_COLLECTION =
  process.env.MONGO_PASSWORD_RESETS_COLLECTION || 'password_resets';

const CODE_LIFETIME_MS = 15 * 60 * 1000;
const MAX_GUESSES_PER_CODE = 5;
const SEND_WINDOW_MS = 60 * 60 * 1000;
const MAX_SENDS_PER_WINDOW = 5;

/** One per user, kept apart from the user record so it never reaches a client. */
interface PasswordReset {
  _id: string;
  codeHash: string;
  expiresAt: Date;
  guesses: number;
  windowStart: Date;
  sent: number;
}

function getCollection(): Collection<PasswordReset> {
  return getMongoClient().db(getMongoDbName()).collection<PasswordReset>(PASSWORD_RESET_COLLECTION);
}

function hashCode(userId: string, code: string): string {
  return createHmac('sha256', process.env.JWT_SECRET!).update(`${userId}:${code}`).digest('hex');
}

/** Makes a new code, replacing any earlier one. Null when too many were sent this hour. */
export async function issueResetCode(userId: string): Promise<string | null> {
  const code = randomInt(100000, 1000000).toString();
  const now = Date.now();
  const fresh = {
    codeHash: hashCode(userId, code),
    expiresAt: new Date(now + CODE_LIFETIME_MS),
    guesses: 0,
  };

  try {
    // First code, or the last window is over.
    await getCollection().updateOne(
      { _id: userId, windowStart: { $lte: new Date(now - SEND_WINDOW_MS) } },
      { $set: { ...fresh, windowStart: new Date(now), sent: 1 } },
      { upsert: true }
    );
    return code;
  } catch (error: unknown) {
    // Duplicate key: this user already has a window open.
    if ((error as { code?: number }).code !== 11000) throw error;
  }

  const result = await getCollection().updateOne(
    { _id: userId, sent: { $lt: MAX_SENDS_PER_WINDOW } },
    { $set: fresh, $inc: { sent: 1 } }
  );
  return result.matchedCount === 1 ? code : null;
}

/** True once for the right code. Every try counts, and a code dies after too many. */
export async function redeemResetCode(userId: string, code: string): Promise<boolean> {
  const reset = await getCollection().findOneAndUpdate(
    { _id: userId, expiresAt: { $gt: new Date() }, guesses: { $lt: MAX_GUESSES_PER_CODE } },
    { $inc: { guesses: 1 } }
  );
  if (!reset) return false;

  const matches = timingSafeEqual(
    Buffer.from(reset.codeHash, 'hex'),
    Buffer.from(hashCode(userId, code), 'hex')
  );
  if (!matches) return false;

  const { deletedCount } = await getCollection().deleteOne({ _id: userId, codeHash: reset.codeHash });
  return deletedCount === 1;
}
