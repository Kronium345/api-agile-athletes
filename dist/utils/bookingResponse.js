import { isWithinFreeCancellationWindow } from "../services/bookingPolicy.js";
export function toBookingResponse(booking, names) {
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
        freeCancellationAvailable: booking.status === 'confirmed' && isWithinFreeCancellationWindow(booking),
        createdAt: booking.createdAt,
        updatedAt: booking.updatedAt,
    };
}
export function toBookingSlotResponse(slot) {
    return {
        id: slot.slotId,
        slotId: slot.slotId,
        trainerId: slot.trainerId,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        available: slot.available,
    };
}
