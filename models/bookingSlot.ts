import { Collection } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { getMongoClient, getMongoDbName } from '../config/mongoClient.ts';

const COLLECTION = process.env.MONGO_BOOKING_SLOTS_COLLECTION || 'booking_slots';

export interface BookingSlot {
  slotId: string;
  trainerId: string;
  startsAt: string;
  endsAt: string;
  available: boolean;
}

export interface SlotInput {
  startsAt: string;
  endsAt: string;
  available?: boolean;
}

function getCollection(): Collection<BookingSlot> {
  return getMongoClient().db(getMongoDbName()).collection<BookingSlot>(COLLECTION);
}

let indexesEnsured = false;

export async function ensureBookingSlotIndexes(): Promise<void> {
  if (indexesEnsured) return;
  const col = getCollection();
  await col.createIndex({ slotId: 1 }, { unique: true });
  await col.createIndex({ trainerId: 1, startsAt: 1 });
  await col.createIndex({ trainerId: 1, available: 1, startsAt: 1 });
  indexesEnsured = true;
}

export async function listAvailableSlots(trainerId: string): Promise<BookingSlot[]> {
  const now = new Date().toISOString();
  return getCollection()
    .find({ trainerId, available: true, startsAt: { $gte: now } })
    .sort({ startsAt: 1 })
    .toArray();
}

/** Every future slot the trainer owns, booked ones included, for their own editor. */
export async function listSlotsForTrainer(trainerId: string): Promise<BookingSlot[]> {
  const now = new Date().toISOString();
  return getCollection()
    .find({ trainerId, endsAt: { $gte: now } })
    .sort({ startsAt: 1 })
    .toArray();
}

export async function getSlotById(slotId: string): Promise<BookingSlot | null> {
  return getCollection().findOne({ slotId });
}

/**
 * Take the slot for a booking in one atomic write.
 *
 * Two members hitting the same slot within milliseconds of each other both used to
 * pass a read-then-write availability check, so both got a PaymentIntent for one
 * session. Only the write that flips `available` from true wins here; the loser gets
 * null and a 409.
 */
export async function claimSlot(
  slotId: string,
  trainerId: string
): Promise<BookingSlot | null> {
  const result = await getCollection().findOneAndUpdate(
    { slotId, trainerId, available: true, startsAt: { $gte: new Date().toISOString() } },
    { $set: { available: false } },
    { returnDocument: 'after' }
  );
  return result ?? null;
}

function normalizeSlots(slots: SlotInput[]): SlotInput[] {
  const seen = new Set<string>();
  const out: SlotInput[] = [];
  for (const slot of slots) {
    const startsAt = new Date(slot.startsAt).toISOString();
    const endsAt = new Date(slot.endsAt).toISOString();
    const key = `${startsAt}|${endsAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ startsAt, endsAt, available: slot.available !== false });
  }
  return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

/**
 * Replace the trainer's *bookable* slots with `slots`.
 *
 * Slots already taken by a booking are left alone: wiping them would leave paid
 * bookings pointing at a slot that no longer exists, and would silently re-open a
 * session the trainer has already sold.
 */
export async function replaceTrainerSlots(
  trainerId: string,
  slots: SlotInput[]
): Promise<BookingSlot[]> {
  const col = getCollection();
  await ensureBookingSlotIndexes();

  const booked = await col.find({ trainerId, available: false }).toArray();
  const bookedKeys = new Set(booked.map((s) => `${s.startsAt}|${s.endsAt}`));

  await col.deleteMany({ trainerId, available: true });

  const docs: BookingSlot[] = normalizeSlots(slots)
    .filter((s) => !bookedKeys.has(`${s.startsAt}|${s.endsAt}`))
    .map((s) => ({
      slotId: uuidv4(),
      trainerId,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      available: s.available !== false,
    }));

  if (docs.length) await col.insertMany(docs);
  return listSlotsForTrainer(trainerId);
}

/** Add slots without touching the trainer's existing ones. */
export async function addTrainerSlots(
  trainerId: string,
  slots: SlotInput[]
): Promise<BookingSlot[]> {
  const col = getCollection();
  await ensureBookingSlotIndexes();

  const existing = await col.find({ trainerId }).toArray();
  const existingKeys = new Set(existing.map((s) => `${s.startsAt}|${s.endsAt}`));

  const docs: BookingSlot[] = normalizeSlots(slots)
    .filter((s) => !existingKeys.has(`${s.startsAt}|${s.endsAt}`))
    .map((s) => ({
      slotId: uuidv4(),
      trainerId,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      available: true,
    }));

  if (docs.length) await col.insertMany(docs);
  return listSlotsForTrainer(trainerId);
}

/** Trainers may only delete slots nobody has booked. */
export async function deleteTrainerSlot(
  trainerId: string,
  slotId: string
): Promise<'deleted' | 'booked' | 'missing'> {
  const slot = await getCollection().findOne({ slotId, trainerId });
  if (!slot) return 'missing';
  if (!slot.available) return 'booked';
  await getCollection().deleteOne({ slotId, trainerId });
  return 'deleted';
}

export async function markSlotUnavailable(slotId: string): Promise<void> {
  await getCollection().updateOne({ slotId }, { $set: { available: false } });
}

export async function markSlotAvailable(slotId: string): Promise<void> {
  await getCollection().updateOne({ slotId }, { $set: { available: true } });
}

/** Drop past slots that were never booked so the editor stays clean. */
export async function pruneExpiredSlots(trainerId?: string): Promise<number> {
  const filter: Record<string, unknown> = {
    available: true,
    endsAt: { $lt: new Date().toISOString() },
  };
  if (trainerId) filter.trainerId = trainerId;
  const result = await getCollection().deleteMany(filter);
  return result.deletedCount ?? 0;
}
