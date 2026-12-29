import type { Response } from 'express';
import {
  countFreeUses,
  holdFreeUse,
  markFreeUseUsed,
  releaseFreeUse,
  type FreeHold,
} from '../models/freeUsage.ts';
import { getPremiumStatus, type PremiumStatus } from './premium.ts';

/** Free goes, ever, per account. */
export const FREE_GOES = {
  /** A fridge scan ends with meal ideas, so that's the step that uses it up. */
  fridgeScan: 1,
  formCoach: 1,
  /** Messages. */
  aiCoach: 3,
} as const;

export type FreeGoFeature = keyof typeof FREE_GOES;

/** Photos are part of the free fridge scan. Capped so they can't be used without limit. */
const FREE_FRIDGE_PHOTOS = 5;
/**
 * The exercise screen offers free users one AI session per exercise per day, counted
 * on the phone. This caps the daily total, so it can't stand in for AI Coach.
 */
const FREE_EXERCISE_SESSIONS_PER_DAY = 10;

export type PremiumFeature =
  | FreeGoFeature
  | 'fridgePhoto'
  | 'exerciseSession'
  /** Mind Assistant, body scan and food scan: no free goes. */
  | 'premiumOnly';

export interface PremiumUse {
  /** Call once the user has a result: only then does it count. */
  complete(): Promise<void>;
  /** Call in `finally`. Gives the go back unless `complete` was called. */
  release(): Promise<void>;
}

const UNCOUNTED: PremiumUse = { complete: async () => {}, release: async () => {} };

function countedUse(hold: FreeHold): PremiumUse {
  let settled = false;
  const settle = async (action: (h: FreeHold) => Promise<void>) => {
    if (settled) return;
    settled = true;
    // The user's result matters more than our count, so never fail the request here.
    await action(hold).catch((error: unknown) =>
      console.error('[premium] could not update free use:', (error as Error).message)
    );
  };
  return { complete: () => settle(markFreeUseUsed), release: () => settle(releaseFreeUse) };
}

async function holdFor(userId: string, feature: PremiumFeature): Promise<FreeHold | null> {
  switch (feature) {
    case 'premiumOnly':
      return null;
    case 'fridgePhoto':
      if ((await countFreeUses(userId, 'fridgeScan')) >= FREE_GOES.fridgeScan) return null;
      return holdFreeUse(userId, feature, FREE_FRIDGE_PHOTOS);
    case 'exerciseSession': {
      const day = new Date().toISOString().slice(0, 10);
      const twoDays = new Date(Date.now() + 48 * 60 * 60 * 1000);
      return holdFreeUse(userId, `${feature}:${day}`, FREE_EXERCISE_SESSIONS_PER_DAY, twoDays);
    }
    default:
      return holdFreeUse(userId, feature, FREE_GOES[feature]);
  }
}

/** Returns null if the user has neither Premium nor a free go left. */
export async function startPremiumUse(
  userId: string,
  feature: PremiumFeature
): Promise<PremiumUse | null> {
  if ((await getPremiumStatus(userId)) !== 'free') return UNCOUNTED;
  const hold = await holdFor(userId, feature);
  return hold ? countedUse(hold) : null;
}

/** 402, with a code so the app can open the subscription screen. */
export function sendPremiumRequired(res: Response) {
  const message = 'This needs Premium. Already subscribed? Tap Restore on the Premium screen.';
  return res.status(402).json({
    success: false,
    code: 'PREMIUM_REQUIRED',
    message,
    error: message,
  });
}

export interface PremiumAccess {
  status: PremiumStatus;
  /** Null unless the user is free: the app then shows its normal Premium screen. */
  freeGoes: Record<FreeGoFeature, { limit: number; remaining: number }> | null;
}

export async function getPremiumAccess(userId: string): Promise<PremiumAccess> {
  const status = await getPremiumStatus(userId);
  if (status !== 'free') return { status, freeGoes: null };

  const features = Object.keys(FREE_GOES) as FreeGoFeature[];
  const entries = await Promise.all(
    features.map(async (feature) => {
      const limit = FREE_GOES[feature];
      const used = await countFreeUses(userId, feature);
      return [feature, { limit, remaining: Math.max(0, limit - used) }] as const;
    })
  );
  return { status, freeGoes: Object.fromEntries(entries) as PremiumAccess['freeGoes'] };
}
