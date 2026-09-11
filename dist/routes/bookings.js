import express from 'express';
import { authenticate } from "../middleware/auth.js";
import { createBooking, ensureBookingIndexes, getBookingById, listBookingsForUser, updateBooking, } from "../models/booking.js";
import { claimSlot, markSlotAvailable } from "../models/bookingSlot.js";
import { getTrainerProfileById, getTrainerProfileByUserId, getTrainerProfilesByIds, } from "../models/trainerProfile.js";
import { getUsersByIds } from "../models/user.js";
import { describeCancellationPolicy, resolveCancellation, } from "../services/bookingPolicy.js";
import { createBookingPaymentIntent, getPlatformCommissionPercent, getStripe, stripePaymentModeMismatch, } from "../services/stripeConnect.js";
import { toBookingResponse } from "../utils/bookingResponse.js";
import { routeParam } from "../utils/routeParams.js";
import { getDisplayName } from "../utils/userDisplay.js";
const router = express.Router();
router.use(async (_req, _res, next) => {
    try {
        await ensureBookingIndexes();
        next();
    }
    catch (error) {
        next(error);
    }
});
/** Resolve the trainer and member display names for a set of bookings in two queries. */
async function nameLookup(bookings) {
    const trainerIds = [...new Set(bookings.map((b) => b.trainerId))];
    const memberIds = [...new Set(bookings.map((b) => b.memberId))];
    const [trainers, members] = await Promise.all([
        getTrainerProfilesByIds(trainerIds),
        getUsersByIds(memberIds),
    ]);
    const trainerNames = new Map(trainers.map((t) => [t.trainerId, t.displayName]));
    const memberNames = new Map(members.map((u) => [u.userId, getDisplayName(u)]));
    return {
        trainerName: (id) => trainerNames.get(id) || 'Trainer',
        memberName: (id) => memberNames.get(id) || 'Member',
    };
}
async function respondWithBooking(res, booking, status = 200, extra = {}) {
    const names = await nameLookup([booking]);
    return res.status(status).json({
        success: true,
        booking: toBookingResponse(booking, {
            trainerName: names.trainerName(booking.trainerId),
            memberName: names.memberName(booking.memberId),
        }),
        ...extra,
    });
}
/** Cancellation terms, shown in checkout before the member pays. */
router.get('/policy', (_req, res) => {
    return res.json({
        success: true,
        policy: describeCancellationPolicy(),
        commissionPercent: getPlatformCommissionPercent(),
    });
});
router.post('/', authenticate, async (req, res) => {
    let claimedSlotId = null;
    try {
        const { trainerId, slotId } = req.body;
        if (!trainerId || !slotId) {
            return res.status(400).json({ success: false, error: 'trainerId and slotId are required' });
        }
        const trainer = await getTrainerProfileById(trainerId);
        if (!trainer?.published) {
            return res.status(404).json({ success: false, error: 'Trainer not found' });
        }
        if (trainer.userId === req.userId) {
            return res.status(400).json({ success: false, error: 'You cannot book your own sessions' });
        }
        if (!trainer.stripeConnectOnboarded ||
            !trainer.chargesEnabled ||
            !trainer.stripeConnectAccountId) {
            return res.status(400).json({
                success: false,
                error: 'Trainer is not set up to accept payments yet',
            });
        }
        const stripe = getStripe();
        if (!stripe) {
            return res.status(503).json({ success: false, error: 'Stripe is not configured' });
        }
        // Claim before charging: the slot flips to unavailable in the same write that
        // checks it, so a simultaneous booking of the same session gets the 409.
        const slot = await claimSlot(slotId, trainerId);
        if (!slot) {
            return res.status(409).json({ success: false, error: 'That slot was just taken' });
        }
        claimedSlotId = slot.slotId;
        const amountPence = Math.round((trainer.priceFrom || 50) * 100);
        const platformFeePence = Math.round((amountPence * getPlatformCommissionPercent()) / 100);
        const booking = await createBooking({
            trainerId,
            memberId: req.userId,
            slotId,
            startsAt: slot.startsAt,
            endsAt: slot.endsAt,
            amountPence,
            platformFeePence,
            trainerPayoutPence: amountPence - platformFeePence,
        });
        const payment = await createBookingPaymentIntent({
            amountPence,
            trainerConnectAccountId: trainer.stripeConnectAccountId,
            bookingId: booking.bookingId,
            trainerId,
            memberId: req.userId,
        });
        const updated = await updateBooking(booking.bookingId, {
            stripePaymentIntentId: payment.paymentIntentId,
            platformFeePence: payment.platformFeePence,
            trainerPayoutPence: amountPence - payment.platformFeePence,
        });
        return respondWithBooking(res, updated ?? booking, 201, {
            clientSecret: payment.clientSecret,
            policy: describeCancellationPolicy(),
        });
    }
    catch (error) {
        const err = error;
        console.error('POST /bookings error:', err);
        // Don't strand the slot if PaymentIntent creation blew up after the claim.
        if (claimedSlotId) {
            await markSlotAvailable(claimedSlotId).catch(() => undefined);
        }
        return res
            .status(500)
            .json({ success: false, error: err.message || 'Failed to create booking' });
    }
});
router.post('/:id/confirm', authenticate, async (req, res) => {
    try {
        const bookingId = routeParam(req.params.id);
        const booking = await getBookingById(bookingId);
        if (!booking) {
            return res.status(404).json({ success: false, error: 'Booking not found' });
        }
        if (booking.memberId !== req.userId) {
            return res.status(403).json({ success: false, error: 'Unauthorized' });
        }
        if (booking.status === 'confirmed' || booking.status === 'completed') {
            return respondWithBooking(res, booking);
        }
        const stripe = getStripe();
        if (stripe && booking.stripePaymentIntentId) {
            const intent = await stripe.paymentIntents.retrieve(booking.stripePaymentIntentId);
            if (intent.status === 'succeeded') {
                const updated = await updateBooking(bookingId, { status: 'confirmed' });
                return respondWithBooking(res, updated ?? booking);
            }
            if (intent.status === 'processing') {
                return res.status(202).json({
                    success: true,
                    pending: true,
                    error: 'Payment is still processing',
                    booking: toBookingResponse(booking),
                });
            }
        }
        return res.status(400).json({
            success: false,
            error: 'Payment not yet confirmed',
            booking: toBookingResponse(booking),
        });
    }
    catch (error) {
        console.error('POST /bookings/:id/confirm error:', error);
        return res.status(500).json({ success: false, error: 'Failed to confirm booking' });
    }
});
router.get('/me', authenticate, async (req, res) => {
    try {
        const trainerProfile = await getTrainerProfileByUserId(req.userId);
        const bookings = await listBookingsForUser(req.userId, trainerProfile?.trainerId ?? null);
        const names = await nameLookup(bookings);
        return res.json({
            success: true,
            policy: describeCancellationPolicy(),
            bookings: bookings.map((b) => toBookingResponse(b, {
                trainerName: names.trainerName(b.trainerId),
                memberName: names.memberName(b.memberId),
            })),
        });
    }
    catch (error) {
        console.error('GET /bookings/me error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch bookings' });
    }
});
router.post('/:id/cancel', authenticate, async (req, res) => {
    try {
        const bookingId = routeParam(req.params.id);
        const booking = await getBookingById(bookingId);
        if (!booking) {
            return res.status(404).json({ success: false, error: 'Booking not found' });
        }
        const trainerProfile = await getTrainerProfileByUserId(req.userId);
        const isMember = booking.memberId === req.userId;
        const isTrainer = trainerProfile?.trainerId === booking.trainerId;
        if (!isMember && !isTrainer) {
            return res.status(403).json({ success: false, error: 'Unauthorized' });
        }
        if (booking.status === 'cancelled') {
            return respondWithBooking(res, booking);
        }
        if (booking.status === 'completed') {
            return res.status(400).json({
                success: false,
                error: 'This session has already taken place',
            });
        }
        const actor = isMember ? 'member' : 'trainer';
        const decision = resolveCancellation({ booking, actor });
        const stripe = getStripe();
        let refundedPence = 0;
        if (stripe && booking.stripePaymentIntentId) {
            try {
                if (decision.cancelIntent) {
                    const intent = await stripe.paymentIntents.retrieve(booking.stripePaymentIntentId);
                    if (intent.status === 'succeeded') {
                        // Payment landed between the read and the cancel; refund instead.
                        const refund = await stripe.refunds.create({
                            payment_intent: booking.stripePaymentIntentId,
                            refund_application_fee: true,
                            reverse_transfer: true,
                        });
                        refundedPence = refund.amount ?? booking.amountPence;
                    }
                    else if (intent.status !== 'canceled') {
                        await stripe.paymentIntents.cancel(booking.stripePaymentIntentId, {
                            cancellation_reason: 'requested_by_customer',
                        });
                    }
                }
                else if (decision.refundPence > 0) {
                    const refund = await stripe.refunds.create({
                        payment_intent: booking.stripePaymentIntentId,
                        amount: decision.refundPence,
                        refund_application_fee: decision.refundApplicationFee,
                        reverse_transfer: true,
                    });
                    refundedPence = refund.amount ?? decision.refundPence;
                }
            }
            catch (refundErr) {
                const mismatch = stripePaymentModeMismatch(refundErr);
                console.error('[bookings] refund failed:', refundErr.message);
                // Test PaymentIntents cannot be refunded with a live key (common after a
                // Stripe key switch). There was never live money, so cancel locally.
                if (mismatch === 'test_object_live_key') {
                    console.warn('[bookings] cancelling locally — PaymentIntent is test-mode but STRIPE_SECRET_KEY is live');
                    refundedPence = 0;
                }
                else if (mismatch === 'live_object_test_key') {
                    return res.status(502).json({
                        success: false,
                        error: 'This booking was paid in live Stripe mode, but the server is using a test key. Update STRIPE_SECRET_KEY to sk_live_… and try again.',
                    });
                }
                else {
                    return res.status(502).json({
                        success: false,
                        error: 'Could not process the refund — no changes were made. Please try again.',
                    });
                }
            }
        }
        await markSlotAvailable(booking.slotId);
        const updated = await updateBooking(bookingId, {
            status: 'cancelled',
            cancelledBy: actor,
            cancelledAt: new Date().toISOString(),
            cancellationPolicy: decision.policy,
            refundedPence,
        });
        return respondWithBooking(res, updated ?? booking, 200, {
            refund: {
                refundedPence,
                policy: decision.policy,
                reason: decision.reason,
            },
        });
    }
    catch (error) {
        console.error('POST /bookings/:id/cancel error:', error);
        return res.status(500).json({ success: false, error: 'Failed to cancel booking' });
    }
});
/**
 * Member closed the PaymentSheet without paying.
 *
 * Same effect as cancelling a pending booking, but it lets the app hand the slot
 * back immediately instead of waiting on the sweeper's TTL.
 */
router.post('/:id/abandon', authenticate, async (req, res) => {
    try {
        const bookingId = routeParam(req.params.id);
        const booking = await getBookingById(bookingId);
        if (!booking) {
            return res.status(404).json({ success: false, error: 'Booking not found' });
        }
        if (booking.memberId !== req.userId) {
            return res.status(403).json({ success: false, error: 'Unauthorized' });
        }
        if (booking.status !== 'pending_payment') {
            return respondWithBooking(res, booking);
        }
        const stripe = getStripe();
        if (stripe && booking.stripePaymentIntentId) {
            try {
                const intent = await stripe.paymentIntents.retrieve(booking.stripePaymentIntentId);
                if (intent.status === 'succeeded') {
                    const updated = await updateBooking(bookingId, { status: 'confirmed' });
                    return respondWithBooking(res, updated ?? booking);
                }
                if (intent.status !== 'canceled') {
                    await stripe.paymentIntents.cancel(booking.stripePaymentIntentId, {
                        cancellation_reason: 'abandoned',
                    });
                }
            }
            catch (error) {
                console.warn('[bookings] abandon cleanup failed:', error.message);
            }
        }
        await markSlotAvailable(booking.slotId);
        const updated = await updateBooking(bookingId, {
            status: 'cancelled',
            cancelledBy: 'member',
            cancelledAt: new Date().toISOString(),
            cancellationPolicy: 'pre_payment',
            refundedPence: 0,
        });
        return respondWithBooking(res, updated ?? booking);
    }
    catch (error) {
        console.error('POST /bookings/:id/abandon error:', error);
        return res.status(500).json({ success: false, error: 'Failed to release booking' });
    }
});
export default router;
