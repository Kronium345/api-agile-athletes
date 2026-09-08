import type { Booking } from '../models/booking.ts';
import type { BookingSlot } from '../models/bookingSlot.ts';
import { isWithinFreeCancellationWindow } from '../services/bookingPolicy.ts';

/**
 * Booking as the app consumes it.
 *
 * The app keys lists and calls routes off `id`, while Mongo stores `bookingId`, so
 * both are sent: `id` for clients, `bookingId` for anything already written against
 * the raw document shape.
 */
export type BookingResponse = {
  id: string;
  bookingId: string;
  trainerId: string;
  trainerName: string;
  memberId: string;
  memberName: string;
  slotId: string;
  startsAt: string;
  endsAt: string;
  amountPence: number;
  currency: string;
  platformFeePence: number;
  trainerPayoutPence: number;
  status: Booking['status'];
  stripePaymentIntentId?: string;
  refundedPence?: number;
  cancellationPolicy?: Booking['cancellationPolicy'];
  cancelledBy?: Booking['cancelledBy'];
  /** True while a member cancellation would still be refunded in full. */
  freeCancellationAvailable: boolean;
  createdAt: string;
  updatedAt: string;
};

export type BookingSlotResponse = {
  id: string;
  slotId: string;
  trainerId: string;
  startsAt: string;
  endsAt: string;
  available: boolean;
};

export function toBookingResponse(
  booking: Booking,
  names?: { trainerName?: string; memberName?: string }
): BookingResponse {
  return {
    id: booking.bookingId,
    bookingId: booking.bookingId,
    trainerId: booking.trainerId,
    trainerName: names?.trainerName || 'Trainer',
    memberId: booking.memberId,
    memberName: names?.memberName || 'Member',
    slotId: booking.slotId,
    startsAt: booking.startsAt,
    endsAt: booking.endsAt,
    amountPence: booking.amountPence,
    currency: booking.currency,
    platformFeePence: booking.platformFeePence,
    trainerPayoutPence: booking.trainerPayoutPence,
    status: booking.status,
    stripePaymentIntentId: booking.stripePaymentIntentId,
    refundedPence: booking.refundedPence,
    cancellationPolicy: booking.cancellationPolicy,
    cancelledBy: booking.cancelledBy,
    freeCancellationAvailable:
      booking.status === 'confirmed' && isWithinFreeCancellationWindow(booking),
    createdAt: booking.createdAt,
    updatedAt: booking.updatedAt,
  };
}

export function toBookingSlotResponse(slot: BookingSlot): BookingSlotResponse {
  return {
    id: slot.slotId,
    slotId: slot.slotId,
    trainerId: slot.trainerId,
    startsAt: slot.startsAt,
    endsAt: slot.endsAt,
    available: slot.available,
  };
}
