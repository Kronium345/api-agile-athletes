import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { describeCancellationPolicy, isWithinFreeCancellationWindow, resolveCancellation, } from "../services/bookingPolicy.js";
const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-06-01T12:00:00.000Z');
function booking(overrides = {}) {
    return {
        bookingId: 'b1',
        trainerId: 'tr1',
        memberId: 'u1',
        slotId: 's1',
        startsAt: new Date(NOW.getTime() + 48 * HOUR).toISOString(),
        endsAt: new Date(NOW.getTime() + 49 * HOUR).toISOString(),
        amountPence: 5000,
        currency: 'gbp',
        platformFeePence: 500,
        trainerPayoutPence: 4500,
        status: 'confirmed',
        stripePaymentIntentId: 'pi_1',
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
        ...overrides,
    };
}
const ENV_KEYS = [
    'BOOKING_CANCELLATION_WINDOW_HOURS',
    'BOOKING_LATE_CANCELLATION_REFUND_PERCENT',
    'BOOKING_PENDING_TTL_MINUTES',
];
afterEach(() => {
    for (const key of ENV_KEYS)
        delete process.env[key];
});
describe('resolveCancellation', () => {
    it('cancels the intent instead of refunding when payment never completed', () => {
        const decision = resolveCancellation({
            booking: booking({ status: 'pending_payment' }),
            actor: 'member',
            now: NOW,
        });
        assert.equal(decision.policy, 'pre_payment');
        assert.equal(decision.cancelIntent, true);
        assert.equal(decision.refundPence, 0);
    });
    it('refunds the member in full when the trainer cancels, however late', () => {
        const decision = resolveCancellation({
            booking: booking({ startsAt: new Date(NOW.getTime() + HOUR).toISOString() }),
            actor: 'trainer',
            now: NOW,
        });
        assert.equal(decision.policy, 'trainer_cancelled');
        assert.equal(decision.refundPence, 5000);
        // The platform gives up its commission so the member is made whole.
        assert.equal(decision.refundApplicationFee, true);
    });
    it('refunds in full outside the cancellation window', () => {
        const decision = resolveCancellation({ booking: booking(), actor: 'member', now: NOW });
        assert.equal(decision.policy, 'free_window');
        assert.equal(decision.refundPence, 5000);
    });
    it('refunds nothing by default inside the cancellation window', () => {
        const decision = resolveCancellation({
            booking: booking({ startsAt: new Date(NOW.getTime() + 2 * HOUR).toISOString() }),
            actor: 'member',
            now: NOW,
        });
        assert.equal(decision.policy, 'late_notice');
        assert.equal(decision.refundPence, 0);
        // Commission stays with the platform; the refund would hit the coach.
        assert.equal(decision.refundApplicationFee, false);
    });
    it('honours a partial late-refund percentage', () => {
        process.env.BOOKING_LATE_CANCELLATION_REFUND_PERCENT = '50';
        const decision = resolveCancellation({
            booking: booking({ startsAt: new Date(NOW.getTime() + 2 * HOUR).toISOString() }),
            actor: 'member',
            now: NOW,
        });
        assert.equal(decision.refundPence, 2500);
    });
    it('respects a custom cancellation window', () => {
        process.env.BOOKING_CANCELLATION_WINDOW_HOURS = '1';
        const decision = resolveCancellation({
            booking: booking({ startsAt: new Date(NOW.getTime() + 2 * HOUR).toISOString() }),
            actor: 'member',
            now: NOW,
        });
        assert.equal(decision.policy, 'free_window');
    });
});
describe('isWithinFreeCancellationWindow', () => {
    it('tracks the configured window', () => {
        assert.equal(isWithinFreeCancellationWindow(booking(), NOW), true);
        assert.equal(isWithinFreeCancellationWindow(booking({ startsAt: new Date(NOW.getTime() + 2 * HOUR).toISOString() }), NOW), false);
    });
});
describe('describeCancellationPolicy', () => {
    it('falls back to sane defaults with nothing configured', () => {
        const policy = describeCancellationPolicy();
        assert.equal(policy.windowHours, 24);
        assert.equal(policy.lateRefundPercent, 0);
        assert.equal(policy.pendingTtlMinutes, 20);
        assert.match(policy.summary, /non-refundable/);
    });
    it('describes a partial refund when one is configured', () => {
        process.env.BOOKING_LATE_CANCELLATION_REFUND_PERCENT = '25';
        assert.match(describeCancellationPolicy().summary, /25% is refunded/);
    });
    it('clamps an out-of-range refund percentage', () => {
        process.env.BOOKING_LATE_CANCELLATION_REFUND_PERCENT = '250';
        assert.equal(describeCancellationPolicy().lateRefundPercent, 100);
    });
});
