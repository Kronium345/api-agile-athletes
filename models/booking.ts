import { Collection } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { getMongoClient, getMongoDbName } from '../config/mongoClient.ts';

const COLLECTION = process.env.MONGO_BOOKINGS_COLLECTION || 'bookings';

export type BookingStatus = 'pending_payment' | 'confirmed' | 'cancelled' | 'completed';

export interface Booking {
  bookingId: string;
  trainerId: string;
  memberId: string;
  slotId: string;
  startsAt: string;
  endsAt: string;
  amountPence: number;
  currency: 'gbp';
  platformFeePence: number;
  trainerPayoutPence: number;
  status: BookingStatus;
  stripePaymentIntentId?: string;
  /** Amount actually refunded, set on cancellation. */
  refundedPence?: number;
  /** Which cancellation rule was applied, for support and receipts. */
  cancellationPolicy?: 'pre_payment' | 'trainer_cancelled' | 'free_window' | 'late_notice';
  cancelledBy?: 'member' | 'trainer' | 'system';
  cancelledAt?: string;
  createdAt: string;
  updatedAt: string;
}

function getCollection(): Collection<Booking> {
  return getMongoClient().db(getMongoDbName()).collection<Booking>(COLLECTION);
}

let indexesEnsured = false;

export async function ensureBookingIndexes(): Promise<void> {
  if (indexesEnsured) return;
  const col = getCollection();
  await col.createIndex({ bookingId: 1 }, { unique: true });
  await col.createIndex({ memberId: 1, startsAt: -1 });
  await col.createIndex({ trainerId: 1, startsAt: -1 });
  await col.createIndex({ status: 1, createdAt: 1 });
  await col.createIndex({ stripePaymentIntentId: 1 }, { sparse: true });
  indexesEnsured = true;
}

export async function createBooking(params: {
  trainerId: string;
  memberId: string;
  slotId: string;
  startsAt: string;
  endsAt: string;
  amountPence: number;
  platformFeePence: number;
  trainerPayoutPence: number;
  stripePaymentIntentId?: string;
}): Promise<Booking> {
  const now = new Date().toISOString();
  const doc: Booking = {
    bookingId: uuidv4(),
    trainerId: params.trainerId,
    memberId: params.memberId,
    slotId: params.slotId,
    startsAt: params.startsAt,
    endsAt: params.endsAt,
    amountPence: params.amountPence,
    currency: 'gbp',
    platformFeePence: params.platformFeePence,
    trainerPayoutPence: params.trainerPayoutPence,
    status: 'pending_payment',
    stripePaymentIntentId: params.stripePaymentIntentId,
    createdAt: now,
    updatedAt: now,
  };
  await getCollection().insertOne(doc);
  return doc;
}

export async function getBookingById(bookingId: string): Promise<Booking | null> {
  return getCollection().findOne({ bookingId });
}

export async function updateBooking(
  bookingId: string,
  updates: Partial<Omit<Booking, 'bookingId' | 'createdAt'>>
): Promise<Booking | null> {
  const updateDoc = { ...updates, updatedAt: new Date().toISOString() };
  await getCollection().updateOne({ bookingId }, { $set: updateDoc });
  return getBookingById(bookingId);
}

export async function listBookingsForUser(
  userId: string,
  trainerProfileId?: string | null
): Promise<Booking[]> {
  const filter = trainerProfileId
    ? { $or: [{ memberId: userId }, { trainerId: trainerProfileId }] }
    : { memberId: userId };

  return getCollection().find(filter).sort({ startsAt: -1 }).toArray();
}

/** Bookings where this trainer profile is the coach (any status). */
export async function listBookingsForTrainer(trainerId: string): Promise<Booking[]> {
  return getCollection().find({ trainerId }).sort({ startsAt: -1 }).toArray();
}

export async function getBookingByPaymentIntent(
  stripePaymentIntentId: string
): Promise<Booking | null> {
  return getCollection().findOne({ stripePaymentIntentId });
}

/**
 * Bookings stuck at `pending_payment` past the checkout window.
 *
 * A member who opens the PaymentSheet and then kills the app leaves the slot held
 * with `available: false` forever, so these get swept and released.
 */
export async function listStalePendingBookings(cutoffIso: string): Promise<Booking[]> {
  return getCollection()
    .find({ status: 'pending_payment', createdAt: { $lt: cutoffIso } })
    .toArray();
}

/** Past confirmed sessions, so bookings settle to `completed` on their own. */
export async function listConfirmedBookingsEndedBefore(cutoffIso: string): Promise<Booking[]> {
  return getCollection()
    .find({ status: 'confirmed', endsAt: { $lt: cutoffIso } })
    .toArray();
}

export async function hasActiveBookingBetween(
  memberId: string,
  trainerId: string
): Promise<boolean> {
  const count = await getCollection().countDocuments(
    { memberId, trainerId, status: { $in: ['pending_payment', 'confirmed', 'completed'] } },
    { limit: 1 }
  );
  return count > 0;
}
