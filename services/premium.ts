import axios from 'axios';

/**
 * Whether a user has Premium, according to RevenueCat.
 *
 * The app logs in to RevenueCat with the same user id we use here, so the two agree.
 * - `unknown`: RevenueCat couldn't be reached. Callers let the request through, so
 *   an outage never locks out someone who has paid.
 * - `not_configured`: no REVENUECAT_SECRET_KEY, so only the app checks Premium.
 */
export type PremiumStatus = 'premium' | 'free' | 'unknown' | 'not_configured';

const ENTITLEMENT_ID = 'premium';
const LOOKUP_TIMEOUT_MS = 6000;
const PREMIUM_CACHE_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 5000;

/** Only "premium" is cached: someone who has just paid must not be told they're free. */
const premiumUntil = new Map<string, number>();

interface RevenueCatEntitlement {
  expires_date?: string | null;
  grace_period_expires_date?: string | null;
}

export function isPremiumCheckConfigured(): boolean {
  return Boolean(process.env.REVENUECAT_SECRET_KEY?.trim());
}

/** When the entitlement ends: Infinity for lifetime, 0 when there isn't one. */
export function entitlementEndsAt(entitlement: RevenueCatEntitlement | undefined): number {
  if (!entitlement) return 0;
  if (entitlement.expires_date === null) return Infinity;
  const ends = [entitlement.expires_date, entitlement.grace_period_expires_date]
    .map((value) => (value ? Date.parse(value) : 0))
    .filter((value) => Number.isFinite(value));
  return Math.max(0, ...ends);
}

export async function getPremiumStatus(userId: string): Promise<PremiumStatus> {
  if (!isPremiumCheckConfigured()) return 'not_configured';

  const now = Date.now();
  if ((premiumUntil.get(userId) ?? 0) > now) return 'premium';
  premiumUntil.delete(userId);

  try {
    const { data } = await axios.get(
      `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(userId)}`,
      {
        headers: { Authorization: `Bearer ${process.env.REVENUECAT_SECRET_KEY!.trim()}` },
        timeout: LOOKUP_TIMEOUT_MS,
      }
    );
    if (!data?.subscriber) throw new Error('Unexpected RevenueCat response');

    const endsAt = entitlementEndsAt(data.subscriber.entitlements?.[ENTITLEMENT_ID]);
    if (endsAt <= now) return 'free';

    if (premiumUntil.size >= MAX_CACHE_ENTRIES) premiumUntil.clear();
    premiumUntil.set(userId, Math.min(endsAt, now + PREMIUM_CACHE_MS));
    return 'premium';
  } catch (error: unknown) {
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    // Never log the error object: it carries the secret key in its headers.
    console.error('[premium] RevenueCat lookup failed; allowing the request', {
      status,
      message: (error as Error).message,
      hint: status === 401 || status === 403 ? 'Check REVENUECAT_SECRET_KEY' : undefined,
    });
    return 'unknown';
  }
}
