import { v4 as uuidv4 } from 'uuid';
import { getMongoClient, getMongoDbName } from "../config/mongoClient.js";
const COLLECTION = process.env.MONGO_BOOKINGS_COLLECTION || 'bookings';
function getCollection() {
    return getMongoClient().db(getMongoDbName()).collection(COLLECTION);
}
let indexesEnsured = false;
export async function ensureBookingIndexes() {
    if (indexesEnsured)
        return;
    const col = getCollection();
    await col.createIndex({ bookingId: 1 }, { unique: true });
    await col.createIndex({ memberId: 1, startsAt: -1 });
    await col.createIndex({ trainerId: 1, startsAt: -1 });
    await col.createIndex({ status: 1, createdAt: 1 });
    await col.createIndex({ stripePaymentIntentId: 1 }, { sparse: true });
    indexesEnsured = true;
}
export async function createBooking(params) {
    const now = new Date().toISOString();
    const doc = {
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
export async function getBookingById(bookingId) {
    return getCollection().findOne({ bookingId });
}
export async function updateBooking(bookingId, updates) {
    const updateDoc = { ...updates, updatedAt: new Date().toISOString() };
    await getCollection().updateOne({ bookingId }, { $set: updateDoc });
    return getBookingById(bookingId);
}
export async function listBookingsForUser(userId, trainerProfileId) {
    const filter = trainerProfileId
        ? { $or: [{ memberId: userId }, { trainerId: trainerProfileId }] }
        : { memberId: userId };
    return getCollection().find(filter).sort({ startsAt: -1 }).toArray();
}
/** Bookings where this trainer profile is the coach (any status). */
export async function listBookingsForTrainer(trainerId) {
    return getCollection().find({ trainerId }).sort({ startsAt: -1 }).toArray();
}
export async function getBookingByPaymentIntent(stripePaymentIntentId) {
    return getCollection().findOne({ stripePaymentIntentId });
}
/**
 * Bookings stuck at `pending_payment` past the checkout window.
 *
 * A member who opens the PaymentSheet and then kills the app leaves the slot held
 * with `available: false` forever, so these get swept and released.
 */
export async function listStalePendingBookings(cutoffIso) {
    return getCollection()
        .find({ status: 'pending_payment', createdAt: { $lt: cutoffIso } })
        .toArray();
}
/** Past confirmed sessions, so bookings settle to `completed` on their own. */
export async function listConfirmedBookingsEndedBefore(cutoffIso) {
    return getCollection()
        .find({ status: 'confirmed', endsAt: { $lt: cutoffIso } })
        .toArray();
}
export async function hasActiveBookingBetween(memberId, trainerId) {
    const count = await getCollection().countDocuments({ memberId, trainerId, status: { $in: ['pending_payment', 'confirmed', 'completed'] } }, { limit: 1 });
    return count > 0;
}
