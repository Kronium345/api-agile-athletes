import Stripe from 'stripe';
import {
  clearTrainerStripeConnect,
  getTrainerProfileByUserId,
  updateTrainerProfile,
  type TrainerProfile,
} from '../models/trainerProfile.ts';

let stripeClient: Stripe | null = null;

export function getStripe(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) return null;
  if (!stripeClient) {
    stripeClient = new Stripe(key);
  }
  return stripeClient;
}

/** `live` | `test` | `none` — used to diagnose mode mismatches after key switches. */
export function getStripeSecretMode(): 'live' | 'test' | 'none' {
  const key = process.env.STRIPE_SECRET_KEY?.trim() || '';
  if (key.startsWith('sk_live')) return 'live';
  if (key.startsWith('sk_test')) return 'test';
  return 'none';
}

/**
 * Stripe returns this when a PaymentIntent id from the other mode is used.
 * Test PIs cannot be refunded with a live key (and vice versa).
 */
export function stripePaymentModeMismatch(
  err: unknown,
): 'test_object_live_key' | 'live_object_test_key' | null {
  const msg = String((err as { message?: string })?.message ?? '');
  if (/exists in test mode/i.test(msg) && /live mode key/i.test(msg)) {
    return 'test_object_live_key';
  }
  if (/exists in live mode/i.test(msg) && /test mode key/i.test(msg)) {
    return 'live_object_test_key';
  }
  return null;
}

export function getPlatformCommissionPercent(): number {
  return Number(process.env.PLATFORM_COMMISSION_PERCENT || 10);
}

export function getFrontendUrl(): string {
  return (process.env.FRONTEND_URL || 'http://localhost:8081').replace(/\/$/, '');
}

export async function getOrCreateConnectAccount(profile: TrainerProfile): Promise<string> {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe is not configured');

  if (profile.stripeConnectAccountId) {
    // Verify the stored account still belongs to this platform/mode. A live acct_
    // left over after switching to sk_test_ (or Connect not enabled) must be cleared.
    try {
      await stripe.accounts.retrieve(profile.stripeConnectAccountId);
      return profile.stripeConnectAccountId;
    } catch (error: unknown) {
      const err = error as { code?: string; message?: string };
      if (err.code === 'platform_account_required') {
        throw new Error(
          'Enable Stripe Connect on your platform account first: https://dashboard.stripe.com/settings/connect',
          { cause: error }
        );
      }
      console.warn(
        '[stripe] clearing stale Connect account',
        profile.stripeConnectAccountId,
        err.code || err.message
      );
      await clearTrainerStripeConnect(profile.userId);
    }
  }

  try {
    const account = await stripe.accounts.create({
      type: 'express',
      country: 'GB',
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
      metadata: { trainerId: profile.trainerId, userId: profile.userId },
    });

    await updateTrainerProfile(profile.userId, {
      stripeConnectAccountId: account.id,
    });

    return account.id;
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    if (err.code === 'platform_account_required') {
      throw new Error(
        'Enable Stripe Connect on your platform account first: https://dashboard.stripe.com/settings/connect',
        { cause: error }
      );
    }
    // New Stripe platforms block Accounts v1 create unless this feature is on.
    if (/Accounts v1|feat_accounts_v1_support|\/v2\/core\/accounts/i.test(err.message || '')) {
      throw new Error(
        'Enable Accounts v1 support in Stripe (or migrate to Accounts v2): https://dashboard.stripe.com/settings/features/feat_accounts_v1_support',
        { cause: error }
      );
    }
    throw error;
  }
}

export async function createAccountLink(accountId: string): Promise<string> {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe is not configured');

  const frontend = getFrontendUrl();
  const link = await stripe.accountLinks.create({
    account: accountId,
    refresh_url: `${frontend}/trainer/stripe/refresh`,
    return_url: `${frontend}/trainer/stripe/return`,
    type: 'account_onboarding',
  });

  return link.url;
}

export async function getConnectStatus(userId: string): Promise<{
  onboarded: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  dashboardUrl?: string;
  /** Set when Stripe rejects Connect calls — usually the platform isn't enabled yet. */
  connectError?: string;
}> {
  const profile = await getTrainerProfileByUserId(userId);
  if (!profile?.stripeConnectAccountId) {
    return { onboarded: false, chargesEnabled: false, payoutsEnabled: false };
  }

  const stripe = getStripe();
  if (!stripe) {
    return {
      onboarded: profile.stripeConnectOnboarded,
      chargesEnabled: Boolean(profile.chargesEnabled),
      payoutsEnabled: Boolean(profile.payoutsEnabled),
    };
  }

  try {
    const account = await stripe.accounts.retrieve(profile.stripeConnectAccountId);
    const chargesEnabled = Boolean(account.charges_enabled);
    const payoutsEnabled = Boolean(account.payouts_enabled);
    const onboarded = chargesEnabled && payoutsEnabled;

    if (
      onboarded !== profile.stripeConnectOnboarded ||
      chargesEnabled !== profile.chargesEnabled ||
      payoutsEnabled !== profile.payoutsEnabled
    ) {
      await updateTrainerProfile(userId, {
        stripeConnectOnboarded: onboarded,
        chargesEnabled,
        payoutsEnabled,
      });
    }

    let dashboardUrl: string | undefined;
    if (onboarded) {
      try {
        const loginLink = await stripe.accounts.createLoginLink(
          profile.stripeConnectAccountId
        );
        dashboardUrl = loginLink.url;
      } catch {
        // login links may fail for incomplete accounts
      }
    }

    return { onboarded, chargesEnabled, payoutsEnabled, dashboardUrl };
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    console.warn(
      '[stripe] getConnectStatus failed:',
      err.code || err.message
    );

    // Fall back to what we already stored so the screen still loads.
    const fallback = {
      onboarded: profile.stripeConnectOnboarded,
      chargesEnabled: Boolean(profile.chargesEnabled),
      payoutsEnabled: Boolean(profile.payoutsEnabled),
    };

    if (err.code === 'platform_account_required') {
      return {
        ...fallback,
        connectError:
          'This Stripe account is not set up as a Connect platform yet. Enable Connect in the Stripe Dashboard (Settings → Connect), then try again.',
      };
    }

    if (
      err.code === 'account_invalid' ||
      err.code === 'resource_missing' ||
      /no such account/i.test(err.message || '')
    ) {
      return {
        ...fallback,
        connectError:
          'The saved Connect account does not match this Stripe mode (test vs live). Reconnect Stripe from the app.',
      };
    }

    return {
      ...fallback,
      connectError: err.message || 'Could not refresh Stripe Connect status',
    };
  }
}

export async function syncConnectAccountFromWebhook(account: Stripe.Account): Promise<void> {
  const userId = account.metadata?.userId;
  if (!userId) return;

  // An account they no longer use must not replace the one they do.
  const profile = await getTrainerProfileByUserId(userId);
  if (profile?.stripeConnectAccountId !== account.id) return;

  const chargesEnabled = Boolean(account.charges_enabled);
  const payoutsEnabled = Boolean(account.payouts_enabled);

  await updateTrainerProfile(userId, {
    stripeConnectOnboarded: chargesEnabled && payoutsEnabled,
    chargesEnabled,
    payoutsEnabled,
  });
}

export async function createBookingPaymentIntent(params: {
  amountPence: number;
  trainerConnectAccountId: string;
  bookingId: string;
  trainerId: string;
  memberId: string;
}): Promise<{ paymentIntentId: string; clientSecret: string; platformFeePence: number }> {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe is not configured');

  const platformFeePence = Math.round(
    (params.amountPence * getPlatformCommissionPercent()) / 100
  );

  const intent = await stripe.paymentIntents.create({
    amount: params.amountPence,
    currency: 'gbp',
    application_fee_amount: platformFeePence,
    transfer_data: { destination: params.trainerConnectAccountId },
    metadata: {
      bookingId: params.bookingId,
      trainerId: params.trainerId,
      memberId: params.memberId,
    },
  });

  if (!intent.client_secret) {
    throw new Error('PaymentIntent missing client_secret');
  }

  return {
    paymentIntentId: intent.id,
    clientSecret: intent.client_secret,
    platformFeePence,
  };
}
