import express from 'express';
import { getBookingById, getBookingByPaymentIntent, updateBooking, } from "../models/booking.js";
import { markSlotAvailable } from "../models/bookingSlot.js";
import { getStripe, syncConnectAccountFromWebhook } from "../services/stripeConnect.js";
const router = express.Router();
/** Metadata is the fast path; the intent id covers intents created elsewhere. */
async function resolveBooking(intent) {
    const bookingId = intent.metadata?.bookingId;
    if (bookingId) {
        const byId = await getBookingById(bookingId);
        if (byId)
            return byId;
    }
    return getBookingByPaymentIntent(intent.id);
}
router.post('/', async (req, res) => {
    const stripe = getStripe();
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!stripe || !webhookSecret) {
        return res.status(503).json({ success: false, error: 'Stripe webhooks not configured' });
    }
    const sig = req.headers['stripe-signature'];
    if (!sig || typeof sig !== 'string') {
        return res.status(400).json({ success: false, error: 'Missing stripe-signature' });
    }
    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    }
    catch (err) {
        const message = err.message;
        console.error('[stripe webhook] signature verification failed:', message);
        return res.status(400).json({ success: false, error: `Webhook Error: ${message}` });
    }
    try {
        switch (event.type) {
            case 'payment_intent.succeeded': {
                const intent = event.data.object;
                const booking = await resolveBooking(intent);
                // A cancelled booking has already been refunded; don't resurrect it.
                if (booking && booking.status === 'pending_payment') {
                    await updateBooking(booking.bookingId, { status: 'confirmed' });
                }
                break;
            }
            case 'payment_intent.payment_failed':
            case 'payment_intent.canceled': {
                const intent = event.data.object;
                const booking = await resolveBooking(intent);
                if (booking && booking.status === 'pending_payment') {
                    await updateBooking(booking.bookingId, {
                        status: 'cancelled',
                        cancelledBy: 'system',
                        cancelledAt: new Date().toISOString(),
                        cancellationPolicy: 'pre_payment',
                        refundedPence: 0,
                    });
                    await markSlotAvailable(booking.slotId);
                }
                break;
            }
            case 'charge.refunded': {
                const charge = event.data.object;
                const intentId = typeof charge.payment_intent === 'string'
                    ? charge.payment_intent
                    : charge.payment_intent?.id;
                const booking = intentId ? await getBookingByPaymentIntent(intentId) : null;
                if (booking) {
                    const refundedPence = charge.amount_refunded ?? 0;
                    const fullyRefunded = refundedPence >= booking.amountPence;
                    await updateBooking(booking.bookingId, {
                        refundedPence,
                        // Refunds issued from the Stripe dashboard also need to free the slot.
                        ...(fullyRefunded && booking.status !== 'cancelled'
                            ? {
                                status: 'cancelled',
                                cancelledBy: 'system',
                                cancelledAt: new Date().toISOString(),
                            }
                            : {}),
                    });
                    if (fullyRefunded) {
                        await markSlotAvailable(booking.slotId);
                    }
                }
                break;
            }
            case 'account.updated': {
                const account = event.data.object;
                await syncConnectAccountFromWebhook(account);
                break;
            }
            default:
                break;
        }
        return res.json({ received: true });
    }
    catch (error) {
        console.error('[stripe webhook] handler error:', error);
        return res.status(500).json({ success: false, error: 'Webhook handler failed' });
    }
});
export default router;
