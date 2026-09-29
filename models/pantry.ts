import { Collection } from 'mongodb';
import { getMongoClient, getMongoDbName } from '../config/mongoClient.ts';

const COLLECTION = process.env.MONGO_PANTRIES_COLLECTION || 'pantries';

export interface PantryItem {
  /** Ingredient id from the app's catalog (lib/fridgeScan/ingredients.ts), e.g. "greek-yogurt". */
  ingredientId: string;
  name: string;
  category: string;
  quantity: number;
  addedAt: string;
}

/** One document per user; PUT /pantry replaces `items` wholesale. */
export interface PantryDocument {
  userId: string;
  items: PantryItem[];
  createdAt: string;
  updatedAt: string;
}

function getCollection(): Collection<PantryDocument> {
  return getMongoClient().db(getMongoDbName()).collection<PantryDocument>(COLLECTION);
}

let indexesEnsured = false;

export async function ensurePantryIndexes(): Promise<void> {
  if (indexesEnsured) return;
  await getCollection().createIndex({ userId: 1 }, { unique: true });
  indexesEnsured = true;
}

export async function getPantryItems(userId: string): Promise<PantryItem[]> {
  const doc = await getCollection().findOne({ userId });
  return doc?.items ?? [];
}

export async function replacePantryItems(userId: string, items: PantryItem[]): Promise<PantryItem[]> {
  const now = new Date().toISOString();
  const result = await getCollection().findOneAndUpdate(
    { userId },
    {
      $set: { items, updatedAt: now },
      $setOnInsert: { userId, createdAt: now },
    },
    { upsert: true, returnDocument: 'after' }
  );
  return result?.items ?? items;
}
