import fs from 'fs/promises';
import path from 'path';
import type { ClientSession, Db } from 'mongodb';
import { getMongoClient, getMongoDbName } from '../config/mongoClient.ts';
import { FREE_USAGE_COLLECTION } from './freeUsage.ts';
import { PASSWORD_RESET_COLLECTION } from './passwordReset.ts';
import { recomputeTrainerRating } from './trainerProfile.ts';

const USERS_TABLE = process.env.MONGO_USERS_COLLECTION || 'users';
const STEP_HISTORY_TABLE = process.env.MONGO_STEP_HISTORY_COLLECTION || 'step_history';
const ACTIVITY_TABLE = process.env.MONGO_ACTIVITY_COLLECTION || 'user_activity';
const EXERCISE_HISTORY_TABLE = process.env.MONGO_EXERCISE_HISTORY_COLLECTION || 'exercise_history';
const FAVORITES_TABLE = process.env.MONGO_FAVORITES_COLLECTION || 'favorites';
const USER_STATS_TABLE = process.env.MONGO_USER_STATS_COLLECTION || 'user_stats';
const AI_CHAT_TABLE = process.env.MONGO_AI_CHAT_COLLECTION || 'ai_chats';
const FOOD_SCAN_TABLE = process.env.MONGO_FOOD_SCAN_COLLECTION || 'food_scans';
const FOOD_LOG_TABLE = process.env.MONGO_FOOD_LOG_COLLECTION || 'food_logs';
const CALORIE_PREFERENCES_TABLE =
  process.env.MONGO_CALORIE_PREFERENCES_COLLECTION || 'calorie_preferences';
const USER_FRIENDS_TABLE = process.env.MONGO_USER_FRIENDS_COLLECTION || 'user_friends';
const PANTRY_TABLE = process.env.MONGO_PANTRIES_COLLECTION || 'pantries';
const BODY_SCAN_TABLE = process.env.MONGO_BODY_SCANS_COLLECTION || 'body_scans';
const FORM_ANALYSIS_TABLE = process.env.MONGO_FORM_ANALYSES_COLLECTION || 'form_analyses';
const PERFORMANCE_CHECKIN_TABLE =
  process.env.MONGO_PERFORMANCE_CHECKINS_COLLECTION || 'performance_checkins';
const RECOVERY_SESSION_TABLE = process.env.MONGO_RECOVERY_SESSIONS_COLLECTION || 'recovery_sessions';
const PARTNER_CONNECT_TABLE =
  process.env.MONGO_PARTNER_CONNECT_COLLECTION || 'partner_connect_requests';
const TRAINER_LEAD_TABLE = process.env.MONGO_TRAINER_LEADS_COLLECTION || 'trainer_leads';
const TRAINER_REVIEW_TABLE = process.env.MONGO_TRAINER_REVIEWS_COLLECTION || 'trainer_reviews';
const TRAINER_VIDEO_TABLE = process.env.MONGO_TRAINER_VIDEOS_COLLECTION || 'trainer_videos';

function isTransactionUnsupportedError(error: unknown): boolean {
  const err = error as { code?: number; codeName?: string; message?: string };
  const msg = typeof err.message === 'string' ? err.message.toLowerCase() : '';
  if (err.code === 20 && msg.includes('transaction')) return true;
  if (err.codeName === 'IllegalOperation' && msg.includes('transaction')) return true;
  if (msg.includes('replica set') && msg.includes('transaction')) return true;
  if (msg.includes('transactions are not supported')) return true;
  // What a single-server MongoDB answers to the first write of a transaction.
  if (msg.includes('does not support retryable writes')) return true;
  return false;
}

async function removeAvatarIfPresent(avatarPath: unknown): Promise<void> {
  if (typeof avatarPath !== 'string' || !avatarPath.trim()) return;
  const rel = avatarPath.trim();
  const abs = path.isAbsolute(rel) ? rel : path.join(process.cwd(), rel);
  try {
    await fs.unlink(abs);
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      console.warn('[account-deletion] could not remove avatar file', { abs, code });
    }
  }
}

async function deleteUserOwnedDocuments(db: Db, userId: string, session?: ClientSession): Promise<void> {
  const opts = session ? { session } : {};
  await db.collection(STEP_HISTORY_TABLE).deleteMany({ userId }, opts);
  await db.collection(ACTIVITY_TABLE).deleteMany({ userId }, opts);
  await db.collection(EXERCISE_HISTORY_TABLE).deleteMany({ userId }, opts);
  await db.collection(FAVORITES_TABLE).deleteMany({ userId }, opts);
  await db.collection(USER_STATS_TABLE).deleteMany({ userId }, opts);
  await db.collection(AI_CHAT_TABLE).deleteMany({ userId }, opts);
  await db.collection(FOOD_SCAN_TABLE).deleteMany({ userId }, opts);
  await db.collection(FOOD_LOG_TABLE).deleteMany({ userId }, opts);
  await db.collection(CALORIE_PREFERENCES_TABLE).deleteMany({ userId }, opts);
  await db.collection(FREE_USAGE_COLLECTION).deleteMany({ userId }, opts);
  await db.collection(USER_FRIENDS_TABLE).deleteMany(
    { $or: [{ userId }, { friendUserId: userId }] },
    opts
  );
  await db.collection(PANTRY_TABLE).deleteMany({ userId }, opts);
  await db.collection(BODY_SCAN_TABLE).deleteMany({ userId }, opts);
  await db.collection(FORM_ANALYSIS_TABLE).deleteMany({ userId }, opts);
  await db.collection(PERFORMANCE_CHECKIN_TABLE).deleteMany({ userId }, opts);
  await db.collection(RECOVERY_SESSION_TABLE).deleteMany({ userId }, opts);
  await db.collection(PARTNER_CONNECT_TABLE).deleteMany(
    { $or: [{ fromUserId: userId }, { toUserId: userId }] },
    opts
  );
  await db.collection<{ _id: string }>(PASSWORD_RESET_COLLECTION).deleteOne({ _id: userId }, opts);

  // What they wrote to coaches. Bookings stay: they are payment records.
  await db.collection(TRAINER_LEAD_TABLE).deleteMany({ memberId: userId }, opts);
  await db.collection(TRAINER_REVIEW_TABLE).deleteMany({ memberId: userId }, opts);
  await db
    .collection<{ assignedMemberIds: string[] }>(TRAINER_VIDEO_TABLE)
    .updateMany({ assignedMemberIds: userId }, { $pull: { assignedMemberIds: userId } }, opts);

  await db.collection(USERS_TABLE).deleteOne({ userId }, opts);
}

/**
 * Permanently removes the user row and all app data keyed by userId.
 * Sessions are stateless (Bearer resolves to DB user); deleting the user invalidates the token.
 * Uses a multi-document transaction when the deployment supports it; otherwise falls back to sequential deletes.
 */
async function deleteAccountByUserId(userId: string): Promise<void> {
  const client = getMongoClient();
  const db = client.db(getMongoDbName());
  const usersColl = db.collection(USERS_TABLE);
  const userDoc = await usersColl.findOne({ userId });
  const avatarPath = userDoc ? (userDoc as Record<string, unknown>).avatar : undefined;

  const reviewedTrainerIds: string[] = await db
    .collection(TRAINER_REVIEW_TABLE)
    .distinct('trainerId', { memberId: userId });

  const session = client.startSession();
  try {
    try {
      await session.withTransaction(async () => {
        await deleteUserOwnedDocuments(db, userId, session);
      });
    } catch (error: unknown) {
      if (isTransactionUnsupportedError(error)) {
        console.warn('[account-deletion] transactions unavailable; using sequential deletes', {
          userId,
          message: (error as Error)?.message,
        });
        await deleteUserOwnedDocuments(db, userId);
      } else {
        throw error;
      }
    }
  } finally {
    await session.endSession();
  }

  await removeAvatarIfPresent(avatarPath);

  // The account is gone by now, so a failed rating refresh mustn't report an error.
  for (const trainerId of reviewedTrainerIds) {
    await recomputeTrainerRating(trainerId).catch((error: unknown) => {
      console.warn('[account-deletion] could not refresh coach rating', { trainerId, error });
    });
  }
}

export { deleteAccountByUserId };
