import express, { Request, Response } from 'express';
import Stripe from 'stripe';
import {
  getBookingById,
  getBookingByPaymentIntent,
  updateBooking,
  type Booking,
} from '../models/booking.ts';
import { markSlotAvailable } from '../models/bookingSlot.ts';
import { getStripe, syncConnectAccountFromWebhook } from '../services/stripeConnect.ts';

const router = express.Router();

/** Metadata is the fast path; the intent id covers intents created elsewhere. */
async function resolveBooking(intent: Stripe.PaymentIntent): Promise<Booking | null> {
  const bookingId = intent.metadata?.bookingId;
  if (bookingId) {
    const byId = await getBookingById(bookingId);
    if (byId) return byId;
  }
  return getBookingByPaymentIntent(intent.id);
}

/**
 * Stripe calls this URL from two webhooks, each with its own secret: one for our own
 * account (payments), one for coaches' connected accounts (payout status).
 */
function verifyEvent(stripe: Stripe, body: Buffer, sig: string, secrets: string[]): Stripe.Event {
  let failure: unknown;
  for (const secret of secrets) {
    try {
      return stripe.webhooks.constructEvent(body, sig, secret);
    } catch (err) {
      failure = err;
    }
  }
  throw failure;
}

router.post('/', async (req: Request, res: Response) => {
  const stripe = getStripe();
  const secrets = [
    process.env.STRIPE_WEBHOOK_SECRET?.trim(),
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET?.trim(),
  ].filter((secret): secret is string => Boolean(secret));

  if (!stripe || !secrets.length) {
    return res.status(503).json({ success: false, error: 'Stripe webhooks not configured' });
  }

  const sig = req.headers['stripe-signature'];
  if (!sig || typeof sig !== 'string') {
    return res.status(400).json({ success: false, error: 'Missing stripe-signature' });
  }

  let event: Stripe.Event;
  try {
    event = verifyEvent(stripe, req.body as Buffer, sig, secrets);
  } catch (err) {
    const message = (err as Error).message;
    console.error('[stripe webhook] signature verification failed:', message);
    return res.status(400).json({ success: false, error: `Webhook Error: ${message}` });
  }

  // Set on events from a coach's account. Bookings are paid on ours, so ignore the rest.
  if (event.account && event.type !== 'account.updated') {
    return res.json({ received: true });
  }

  try {
    switch (event.type) {
      case 'payment_intent.succeeded': {
        const intent = event.data.object as Stripe.PaymentIntent;
        const booking = await resolveBooking(intent);
        // A cancelled booking has already been refunded; don't resurrect it.
        if (booking && booking.status === 'pending_payment') {
          await updateBooking(booking.bookingId, { status: 'confirmed' });
        }
        break;
      }
      case 'payment_intent.payment_failed':
      case 'payment_intent.canceled': {
        const intent = event.data.object as Stripe.PaymentIntent;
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
        const charge = event.data.object as Stripe.Charge;
        const intentId =
          typeof charge.payment_intent === 'string'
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
                  status: 'cancelled' as const,
                  cancelledBy: 'system' as const,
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
        const account = event.data.object as Stripe.Account;
        await syncConnectAccountFromWebhook(account);
        break;
      }
      default:
        break;
    }

    return res.json({ received: true });
  } catch (error: unknown) {
    console.error('[stripe webhook] handler error:', error);
    return res.status(500).json({ success: false, error: 'Webhook handler failed' });
  }
});

export default router;
