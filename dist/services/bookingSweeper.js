import { listConfirmedBookingsEndedBefore, listStalePendingBookings, updateBooking, } from "../models/booking.js";
import { markSlotAvailable, pruneExpiredSlots } from "../models/bookingSlot.js";
import { getPendingPaymentTtlMinutes } from "./bookingPolicy.js";
import { getStripe } from "./stripeConnect.js";
/**
 * Release slots held by checkouts nobody finished, and settle finished sessions.
 *
 * Creating a booking marks its slot unavailable before the member pays, so an
 * abandoned PaymentSheet would otherwise keep that time permanently unbookable and
 * cost the trainer the sale.
 */
export async function sweepBookings() {
    const stripe = getStripe();
    const cutoff = new Date(Date.now() - getPendingPaymentTtlMinutes() * 60 * 1000).toISOString();
    let releasedSlots = 0;
    for (const booking of await listStalePendingBookings(cutoff)) {
        // The webhook may still be in flight, so ask Stripe before writing anything off.
        if (stripe && booking.stripePaymentIntentId) {
            try {
                const intent = await stripe.paymentIntents.retrieve(booking.stripePaymentIntentId);
                if (intent.status === 'succeeded' || intent.status === 'processing') {
                    if (intent.status === 'succeeded') {
                        await updateBooking(booking.bookingId, { status: 'confirmed' });
                    }
                    continue;
                }
                if (intent.status !== 'canceled') {
                    await stripe.paymentIntents.cancel(booking.stripePaymentIntentId, {
                        cancellation_reason: 'abandoned',
                    });
                }
            }
            catch (error) {
                console.warn(`[bookings] sweep could not reconcile ${booking.bookingId}:`, error.message);
                continue;
            }
        }
        await updateBooking(booking.bookingId, {
            status: 'cancelled',
            cancelledBy: 'system',
            cancelledAt: new Date().toISOString(),
            cancellationPolicy: 'pre_payment',
            refundedPence: 0,
        });
        await markSlotAvailable(booking.slotId);
        releasedSlots += 1;
    }
    let completedBookings = 0;
    for (const booking of await listConfirmedBookingsEndedBefore(new Date().toISOString())) {
        await updateBooking(booking.bookingId, { status: 'completed' });
        completedBookings += 1;
    }
    const prunedSlots = await pruneExpiredSlots();
    if (releasedSlots || completedBookings || prunedSlots) {
        console.log('[bookings] sweep:', { releasedSlots, completedBookings, prunedSlots });
    }
    return { releasedSlots, completedBookings, prunedSlots };
}
let timer = null;
/** Run the sweep on a loop so slots free themselves without an external cron. */
export function startBookingSweeper() {
    if (timer)
        return;
    const minutes = Number(process.env.BOOKING_SWEEP_INTERVAL_MINUTES || 5);
    const intervalMs = Math.max(1, Number.isFinite(minutes) ? minutes : 5) * 60 * 1000;
    void sweepBookings().catch((error) => console.error('[bookings] initial sweep failed:', error));
    timer = setInterval(() => {
        void sweepBookings().catch((error) => console.error('[bookings] sweep failed:', error));
    }, intervalMs);
    timer.unref?.();
    console.log(`[bookings] sweeper running every ${intervalMs / 60000} min`);
}
