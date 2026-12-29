import fs from 'fs/promises';
import path from 'path';
import type { ClientSession, Db } from 'mongodb';
import { getMongoClient, getMongoDbName } from '../config/mongoClient.ts';
import { FREE_USAGE_COLLECTION } from './freeUsage.ts';
import { PASSWORD_RESET_COLLECTION } from './passwordReset.ts';
import {
  getTrainerProfileByUserId,
  recomputeTrainerRating,
  updateTrainerProfile,
} from './trainerProfile.ts';
import { listTrainerVideosForTrainer } from './trainerVideo.ts';
import { deleteTrainerVideoObject } from '../services/trainerVideoStorage.ts';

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
const TRAINER_PROFILE_TABLE = process.env.MONGO_TRAINER_PROFILES_COLLECTION || 'trainer_profiles';
const BOOKING_SLOT_TABLE = process.env.MONGO_BOOKING_SLOTS_COLLECTION || 'booking_slots';
const BOOKING_TABLE = process.env.MONGO_BOOKINGS_COLLECTION || 'bookings';

/** They still have sessions to give or attend. Cancelling is what refunds and frees the slot. */
export class UpcomingSessionsError extends Error {
  readonly role: 'coach' | 'member';

  constructor(role: 'coach' | 'member') {
    super(`Upcoming sessions as a ${role}`);
    this.role = role;
  }
}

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

/** Throws if they have sessions, on either side, that are booked or being paid for. */
async function assertNoUpcomingSessions(
  db: Db,
  userId: string,
  trainerId: string | undefined,
  opts: { session?: ClientSession }
): Promise<void> {
  const upcoming = {
    status: { $in: ['pending_payment', 'confirmed'] },
    endsAt: { $gt: new Date().toISOString() },
  };
  const bookings = db.collection(BOOKING_TABLE);
  if (trainerId && (await bookings.findOne({ trainerId, ...upcoming }, opts))) {
    throw new UpcomingSessionsError('coach');
  }
  if (await bookings.findOne({ memberId: userId, ...upcoming }, opts)) {
    throw new UpcomingSessionsError('member');
  }
}

async function deleteCoachDocuments(
  db: Db,
  trainerId: string,
  opts: { session?: ClientSession }
): Promise<void> {
  await db.collection(BOOKING_SLOT_TABLE).deleteMany({ trainerId }, opts);
  await db.collection(TRAINER_LEAD_TABLE).deleteMany({ trainerId }, opts);
  await db.collection(TRAINER_REVIEW_TABLE).deleteMany({ trainerId }, opts);
  await db.collection(TRAINER_VIDEO_TABLE).deleteMany({ trainerId }, opts);
  await db
    .collection<{ savedTrainerIds: string[] }>(USERS_TABLE)
    .updateMany({ savedTrainerIds: trainerId }, { $pull: { savedTrainerIds: trainerId } }, opts);
  // Last, so a coach is still listed if something above fails without a transaction.
  await db.collection(TRAINER_PROFILE_TABLE).deleteOne({ trainerId }, opts);
}

async function deleteUserOwnedDocuments(
  db: Db,
  userId: string,
  trainerId?: string,
  session?: ClientSession
): Promise<void> {
  const opts = session ? { session } : {};
  // Before any delete, because it can refuse.
  await assertNoUpcomingSessions(db, userId, trainerId, opts);
  if (trainerId) await deleteCoachDocuments(db, trainerId, opts);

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
 * Throws UpcomingSessionsError, leaving everything in place, if they have sessions to come.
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

  const coach = await getTrainerProfileByUserId(userId);
  const videos = coach ? await listTrainerVideosForTrainer(coach.trainerId) : [];
  // Hide the coach before looking at their bookings, so no new one can slip in.
  if (coach?.published) await updateTrainerProfile(userId, { published: false });

  const session = client.startSession();
  try {
    try {
      await session.withTransaction(async () => {
        await deleteUserOwnedDocuments(db, userId, coach?.trainerId, session);
      });
    } catch (error: unknown) {
      if (isTransactionUnsupportedError(error)) {
        console.warn('[account-deletion] transactions unavailable; using sequential deletes', {
          userId,
          message: (error as Error)?.message,
        });
        await deleteUserOwnedDocuments(db, userId, coach?.trainerId);
      } else {
        throw error;
      }
    }
  } catch (error: unknown) {
    if (coach?.published) await updateTrainerProfile(userId, { published: true });
    throw error;
  } finally {
    await session.endSession();
  }

  await removeAvatarIfPresent(avatarPath);

  // The account is gone by now, so a failure below mustn't report an error.
  for (const video of videos) {
    await deleteTrainerVideoObject(video.storageKey, video.thumbnailKey).catch((error: unknown) => {
      console.warn('[account-deletion] could not remove coach video file', {
        storageKey: video.storageKey,
        message: (error as Error)?.message,
      });
    });
  }
  for (const trainerId of reviewedTrainerIds) {
    await recomputeTrainerRating(trainerId).catch((error: unknown) => {
      console.warn('[account-deletion] could not refresh coach rating', { trainerId, error });
    });
  }
}

export { deleteAccountByUserId };
