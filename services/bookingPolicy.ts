import type { Booking } from '../models/booking.ts';

/** Hours before the session where a member can still cancel for a full refund. */
export function getCancellationWindowHours(): number {
  const raw = Number(process.env.BOOKING_CANCELLATION_WINDOW_HOURS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 24;
}

/** Share of the fee refunded when a member cancels inside the window. */
export function getLateCancellationRefundPercent(): number {
  const raw = Number(process.env.BOOKING_LATE_CANCELLATION_REFUND_PERCENT);
  if (!Number.isFinite(raw)) return 0;
  return Math.min(100, Math.max(0, raw));
}

/** How long an unpaid booking may hold a slot before the sweeper releases it. */
export function getPendingPaymentTtlMinutes(): number {
  const raw = Number(process.env.BOOKING_PENDING_TTL_MINUTES);
  return Number.isFinite(raw) && raw > 0 ? raw : 20;
}

export type CancelActor = 'member' | 'trainer' | 'system';

export type RefundDecision = {
  policy: NonNullable<Booking['cancellationPolicy']>;
  refundPence: number;
  /**
   * Whether Stripe pulls our commission back too.
   *
   * True means the platform gives up its cut and the member is made whole out of
   * both sides. False leaves the commission with us and takes the refund from the
   * trainer's balance, which is what a late-notice cancellation should do.
   */
  refundApplicationFee: boolean;
  /** Cancel the PaymentIntent instead of refunding — nothing was captured yet. */
  cancelIntent: boolean;
  reason: string;
};

export function resolveCancellation(params: {
  booking: Booking;
  actor: CancelActor;
  now?: Date;
}): RefundDecision {
  const { booking, actor } = params;
  const now = params.now ?? new Date();

  if (booking.status === 'pending_payment') {
    return {
      policy: 'pre_payment',
      refundPence: 0,
      refundApplicationFee: false,
      cancelIntent: true,
      reason: 'Checkout was never completed, so nothing is charged.',
    };
  }

  if (actor !== 'member') {
    return {
      policy: 'trainer_cancelled',
      refundPence: booking.amountPence,
      refundApplicationFee: true,
      cancelIntent: false,
      reason:
        actor === 'trainer'
          ? 'Trainer cancelled — the member is refunded in full.'
          : 'Cancelled by Agile Athletes — the member is refunded in full.',
    };
  }

  const windowHours = getCancellationWindowHours();
  const hoursUntilStart =
    (new Date(booking.startsAt).getTime() - now.getTime()) / (1000 * 60 * 60);

  if (hoursUntilStart >= windowHours) {
    return {
      policy: 'free_window',
      refundPence: booking.amountPence,
      refundApplicationFee: true,
      cancelIntent: false,
      reason: `Cancelled more than ${windowHours}h before the session — refunded in full.`,
    };
  }

  const percent = getLateCancellationRefundPercent();
  const refundPence = Math.round((booking.amountPence * percent) / 100);
  return {
    policy: 'late_notice',
    refundPence,
    refundApplicationFee: false,
    cancelIntent: false,
    reason:
      percent > 0
        ? `Cancelled within ${windowHours}h of the session — ${percent}% refunded.`
        : `Cancelled within ${windowHours}h of the session — no refund under the cancellation policy.`,
  };
}

/** Plain-English policy the app shows before a member pays. */
export function describeCancellationPolicy(): {
  windowHours: number;
  lateRefundPercent: number;
  pendingTtlMinutes: number;
  summary: string;
} {
  const windowHours = getCancellationWindowHours();
  const lateRefundPercent = getLateCancellationRefundPercent();
  return {
    windowHours,
    lateRefundPercent,
    pendingTtlMinutes: getPendingPaymentTtlMinutes(),
    summary:
      lateRefundPercent > 0
        ? `Free cancellation up to ${windowHours}h before your session. After that, ${lateRefundPercent}% is refunded.`
        : `Free cancellation up to ${windowHours}h before your session. After that the session is non-refundable.`,
  };
}

/** True when the member can still cancel this booking for a full refund. */
export function isWithinFreeCancellationWindow(booking: Booking, now = new Date()): boolean {
  const hoursUntilStart =
    (new Date(booking.startsAt).getTime() - now.getTime()) / (1000 * 60 * 60);
  return hoursUntilStart >= getCancellationWindowHours();
}
