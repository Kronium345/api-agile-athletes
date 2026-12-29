/**
 * Runs the real routes against a real MongoDB; only outside services are faked.
 * Needs a disposable server: TEST_MONGO_URI=mongodb://127.0.0.1:27017 npm test
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import fs from 'node:fs/promises';
import axios, { AxiosError } from 'axios';
import express from 'express';
import nodemailer from 'nodemailer';
import Stripe from 'stripe';

const uri = process.env.TEST_MONGO_URI;
const skip = uri ? false : 'TEST_MONGO_URI not set';

type Json = Record<string, any>;
const past = '2020-01-01T00:00:00Z';
const future = '2099-01-01T00:00:00Z';

let base = '';
let close = async () => {};
let db: any;
let sign: (id: string) => string;
let premiumModule: typeof import('../services/premium.ts');
let usage: typeof import('../models/freeUsage.ts');

/** What the fake outside services do; reset before each test. */
let world: { expires: Record<string, string | null>; revenueCat: number; ai: 'ok' | 'fail'; aiCalls: number };

async function call(method: string, path: string, user: string | null, body?: Json) {
  const res = await realFetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(user ? { Authorization: `Bearer ${sign(user)}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

const realFetch = globalThis.fetch;
const emails: string[] = [];
const testFolders: string[] = [];
const coach = (user: string | null, prompt = 'hello') =>
  call('POST', '/chat/generate', user, { prompt, mode: 'coach' });
const mealIdeas = (user: string) =>
  call('POST', '/pantry/meal-ideas', user, { ingredients: ['Egg', 'Rice'] });

async function formCoach(user: string) {
  const form = new FormData();
  form.append('video', new Blob([new Uint8Array(10)], { type: 'video/mp4' }), 'v.mp4');
  form.append('exercise', 'back_squat');
  const res = await realFetch(`${base}/api/form-coach/analyze`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sign(user)}` },
    body: form,
  });
  return res.status;
}

before(async () => {
  if (!uri) return;
  Object.assign(process.env, {
    MONGO_URI: uri,
    MONGO_DB_NAME: `access_test_${process.pid}`,
    JWT_SECRET: 'test-secret',
    EMAIL_USER: 'app@example.com',
    EMAIL_APP_PASSWORD: 'x',
    STRIPE_SECRET_KEY: '',
    TRAINER_VIDEO_STORAGE: 'local',
    COHERE_API_KEY: 'x',
    GEMINI_API_KEY: 'x',
    FORM_COACH_API_URL: 'http://form-coach.test',
    CHAT_RATE_LIMIT_DISABLED: 'true',
    MEAL_IDEAS_RATE_LIMIT_DISABLED: 'true',
    PANTRY_PHOTO_SCAN_RATE_LIMIT_DISABLED: 'true',
  });

  axios.defaults.adapter = async (config) => {
    const reply = (status: number, data: unknown) => {
      const response = { status, data, statusText: '', headers: {}, config } as any;
      if (status < 400) return response;
      throw new AxiosError(`HTTP ${status}`, 'ERR', config, null, response);
    };
    const url = String(config.url);
    if (url.includes('api.revenuecat.com')) {
      if (world.revenueCat !== 200) return reply(world.revenueCat, {});
      const id = decodeURIComponent(url.split('/').pop()!);
      const entitlements = id in world.expires ? { premium: { expires_date: world.expires[id] } } : {};
      return reply(200, { subscriber: { entitlements } });
    }
    world.aiCalls++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (world.ai === 'fail') return reply(500, {});
    if (url.includes('cohere')) return reply(200, { text: 'reply' });
    const idea = {
      title: 'Egg fried rice',
      description: 'd',
      ingredientsUsed: ['Egg'],
      missingIngredients: [],
      estimatedMacros: { calories: 1, protein: 1, carbs: 1, fats: 1 },
      prepMinutes: 5,
      steps: ['Cook'],
    };
    const text = JSON.stringify({ ideas: [idea], items: [], otherFoods: [] });
    return reply(200, { candidates: [{ content: { parts: [{ text }] } }] });
  };
  globalThis.fetch = (async (input: any, init?: any) => {
    if (!String(input).startsWith('http://form-coach.test')) return realFetch(input, init);
    if (!String(input).endsWith('/analyze-form')) {
      const exercises = [{ id: 'back_squat', name: 'Back squat', available: true }];
      return Response.json({ status: 'ok', exercises });
    }
    if (world.ai === 'fail') return Response.json({ detail: 'no person found' }, { status: 422 });
    return Response.json({ exercise: 'back_squat', score: 80, issues: [], joint_angles: {} });
  }) as typeof fetch;

  // Must be in place before the routes load the mailer.
  nodemailer.createTransport = (() => ({
    sendMail: async (mail: { html: string }) => {
      emails.push(mail.html);
      return { messageId: 'test' };
    },
    verify: () => {},
  })) as any;

  const mongo = await import('../config/mongoClient.ts');
  await mongo.connectToMongo();
  db = mongo.getMongoClient().db(mongo.getMongoDbName());
  const { signAuthToken } = await import('../utils/jwt.ts');
  sign = (id) => signAuthToken(id, `${id}@example.com`);
  premiumModule = await import('../services/premium.ts');
  usage = await import('../models/freeUsage.ts');
  await usage.ensureFreeUsageIndexes();

  const app = express();
  const webhook = (await import('../routes/stripeWebhook.ts')).default;
  app.use('/webhooks/stripe', express.raw({ type: 'application/json' }), webhook);
  app.use(express.json({ limit: '15mb' }));
  app.use('/chat', (await import('../routes/aiChat.ts')).default);
  app.use('/foodScan', (await import('../routes/foodScan.ts')).default);
  app.use('/pantry', (await import('../routes/pantry.ts')).default);
  app.use('/api/form-coach', (await import('../routes/formCoach.ts')).default);
  app.use('/food', (await import('../routes/foodLog.ts')).default);
  app.use('/preferences', (await import('../routes/caloriePreferences.ts')).default);
  app.use('/analyze-food', (await import('../routes/analyzeFood.ts')).default);
  app.use('/bookings', (await import('../routes/bookings.ts')).default);
  app.use('/auth', (await import('../routes/auth.ts')).default);
  app.use('/premium', (await import('../routes/premium.ts')).default);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = async () => {
    server.closeAllConnections();
    server.close();
    await db.dropDatabase();
    await mongo.getMongoClient().close();
  };
});

after(async () => {
  globalThis.fetch = realFetch;
  for (const folder of testFolders) await fs.rm(folder, { recursive: true, force: true });
  await close();
});

let n = 0;
let ann = '';
let ben = '';
beforeEach(async () => {
  if (!uri) return;
  world = { expires: {}, revenueCat: 200, ai: 'ok', aiCalls: 0 };
  process.env.REVENUECAT_SECRET_KEY = 'sk_test';
  n += 1;
  ann = `ann${n}`;
  ben = `ben${n}`;
  await db.collection('users').insertMany(
    [ann, ben].map((userId) => ({ userId, email: `${userId}@example.com`, name: userId }))
  );
});

test('saved chats need a login and are only for their owner', { skip }, async () => {
  const messages = [{ type: 'user', text: 'private' }];
  const saved = await call('POST', '/chat/save-chat', ann, { userId: ann, title: 't', messages });
  assert.equal(saved.status, 200);
  const id = saved.body.chat._id;

  assert.equal((await call('GET', `/chat/get-chat/${ann}`, null)).status, 401);
  assert.equal((await call('GET', `/chat/get-chat-by-id/${id}`, null)).status, 401);
  assert.equal((await call('DELETE', `/chat/delete-chat/${id}`, null)).status, 401);
  assert.equal((await call('POST', '/chat/save-chat', null, { userId: ann, title: 't', messages })).status, 401);

  assert.equal((await call('GET', `/chat/get-chat/${ann}`, ben)).status, 403);
  assert.equal((await call('GET', `/chat/get-chat-by-id/${id}`, ben)).status, 404);
  assert.equal((await call('DELETE', `/chat/delete-chat/${id}`, ben)).status, 404);
  assert.equal((await call('POST', '/chat/save-chat', ben, { userId: ann, title: 't', messages })).status, 403);
  const hijack = { title: 'hacked', messages, chatId: id };
  assert.equal((await call('POST', '/chat/save-chat', ben, hijack)).status, 404);

  assert.equal((await call('GET', `/chat/get-chat-by-id/${id}`, ann)).body.title, 't');
  assert.equal((await call('GET', `/chat/get-chat/${ann}`, ann)).body.length, 1);
  assert.equal((await call('DELETE', `/chat/delete-chat/${id}`, ann)).status, 200);
});

test('a bare user id is not a login', { skip }, async () => {
  const res = await realFetch(`${base}/chat/get-chat/${ann}`, {
    headers: { Authorization: `Bearer ${ann}` },
  });
  assert.equal(res.status, 401);
});

test('food scans need a login and are only for their owner', { skip }, async () => {
  const foodItems = [{ name: 'Apple', confidence: 1 }];
  const saved = await call('POST', '/foodScan', ann, { userId: ann, foodItems });
  assert.equal(saved.status, 201);
  const id = saved.body._id;
  const now = new Date();
  const lists = [
    '/foodScan/scans/today',
    '/foodScan/scans/week',
    `/foodScan/scans/month/${now.getFullYear()}/${now.getMonth() + 1}`,
  ];

  for (const path of [...lists, '/foodScan/scans/last-three-days', `/foodScan/${ann}`, `/foodScan/${ann}/${id}`]) {
    assert.equal((await call('GET', path, null)).status, 401, path);
  }
  for (const path of lists) {
    assert.equal((await call('GET', path, ann)).body.totalScans, 1, path);
    assert.equal((await call('GET', path, ben)).body.totalScans, 0, path);
    assert.equal((await call('GET', `${path}?userId=${ann}`, ben)).body.totalScans, 0, path);
  }
  assert.equal((await call('GET', `/foodScan/${ann}`, ben)).status, 403);
  assert.equal((await call('GET', `/foodScan/${ann}/${id}`, ben)).status, 403);
  assert.equal((await call('DELETE', `/foodScan/${ann}/${id}`, ben)).status, 403);
  assert.equal((await call('POST', '/foodScan', ben, { userId: ann, foodItems })).status, 403);
  assert.equal((await call('GET', `/foodScan/${ann}/${id}`, ann)).status, 200);
});

const forgot = (user: string) =>
  call('POST', '/auth/forgotpassword', null, { email: `${user}@example.com` });
const reset = (user: string, resetCode: unknown, newPassword = 'new-password') =>
  call('POST', '/auth/resetpassword', null, { email: `${user}@example.com`, resetCode, newPassword });
const lastCode = () => emails.at(-1)!.match(/\b\d{6}\b/)![0];
const wrong = (code: string) => (code === '111111' ? '222222' : '111111');

test('password reset: the code is only ever emailed, and works once', { skip }, async () => {
  process.env.EMAIL_EXPOSE_RESET_CODE = 'true';
  const sent = await forgot(ann);
  delete process.env.EMAIL_EXPOSE_RESET_CODE;
  assert.equal(sent.status, 200);
  const code = lastCode();
  assert.ok(!JSON.stringify(sent.body).includes(code));
  assert.ok(!JSON.stringify(await db.collection('users').findOne({ userId: ann })).includes(code));

  assert.equal((await reset(ben, code)).status, 400);
  assert.equal((await reset(ann, code)).status, 200);
  assert.equal((await reset(ann, code, 'another-one')).status, 400);
  const signIn = { emailOrUsername: `${ann}@example.com`, password: 'new-password' };
  assert.equal((await call('POST', '/auth/login', null, signIn)).status, 200);
});

test('password reset: five wrong guesses kill the code, even sent all at once', { skip }, async () => {
  await forgot(ann);
  const code = lastCode();
  await Promise.all(Array.from({ length: 5 }, () => reset(ann, wrong(code))));
  assert.equal((await reset(ann, code)).status, 400);
  await forgot(ann);
  assert.equal((await reset(ann, lastCode())).status, 200);
});

test('password reset: codes expire, and only five are sent an hour', { skip }, async () => {
  await forgot(ann);
  await db.collection('password_resets').updateOne({ _id: ann }, { $set: { expiresAt: new Date(past) } });
  assert.equal((await reset(ann, lastCode())).status, 400);

  const more = await Promise.all(Array.from({ length: 8 }, () => forgot(ann)));
  assert.equal(more.filter((r) => r.status === 200).length, 4);
  assert.equal(more.filter((r) => r.status === 429).length, 4);
  assert.equal((await forgot(ben)).status, 200);

  await db.collection('password_resets').updateOne({ _id: ann }, { $set: { windowStart: new Date(past) } });
  assert.equal((await forgot(ann)).status, 200);
});

test('password reset: badly formed requests get a 400', { skip }, async () => {
  assert.equal((await call('POST', '/auth/forgotpassword', null, { email: { $gt: '' } })).status, 400);
  assert.equal((await reset(ann, { $ne: null })).status, 400);
});

test('deleting an account removes everything about that person only', { skip }, async () => {
  const owned = [
    'step_history', 'user_activity', 'exercise_history', 'favorites', 'user_stats', 'ai_chats',
    'food_scans', 'food_logs', 'calorie_preferences', 'free_usage', 'pantries', 'body_scans',
    'form_analyses', 'performance_checkins', 'recovery_sessions',
  ];
  for (const name of owned) {
    await db.collection(name).insertMany([ann, ben].map((userId) => ({ userId, sessionId: userId })));
  }
  await db.collection('partner_connect_requests').insertMany([
    { fromUserId: ann, toUserId: ben },
    { fromUserId: ben, toUserId: ann },
    { fromUserId: ben, toUserId: 'someone' },
  ]);
  const coachId = `coach-${ann}`;
  await db.collection('trainer_profiles').insertOne({ trainerId: coachId, userId: coachId });
  await db.collection('trainer_reviews').insertMany([
    { trainerId: coachId, memberId: ann, rating: 1 },
    { trainerId: coachId, memberId: ben, rating: 5 },
  ]);
  await db.collection('trainer_leads').insertMany([{ memberId: ann }, { memberId: ben }]);
  await db.collection('trainer_videos').insertOne({ videoId: coachId, assignedMemberIds: [ann, ben] });
  await db.collection('bookings').insertOne({ bookingId: coachId, memberId: ann });
  await forgot(ann);

  assert.equal((await call('DELETE', '/auth/delete', ann)).status, 204);

  const mentions: string[] = [];
  for (const { name } of await db.listCollections().toArray()) {
    const docs = await db.collection(name).find().toArray();
    // Coach ids contain ann's id, so compare whole values.
    if (docs.some((doc: Json) => JSON.stringify(doc).includes(`"${ann}"`))) mentions.push(name);
  }
  assert.deepEqual(mentions, ['bookings']);
  for (const name of [...owned, 'users']) {
    assert.equal(await db.collection(name).countDocuments({ userId: ben }), 1, name);
  }
  assert.equal(await db.collection('partner_connect_requests').countDocuments({ fromUserId: ben }), 1);
  const trainer = await db.collection('trainer_profiles').findOne({ trainerId: coachId });
  assert.equal(trainer.ratingAvg, 5);
  assert.equal(trainer.reviewCount, 1);
});

/** Makes ann a published coach with one of everything, and ben a member who uses them. */
async function setUpCoach() {
  const trainerId = `trainer-of-${ann}`;
  const storageKey = `trainer-videos/test-${process.pid}-${ann}/clip.mp4`;
  await fs.mkdir(`uploads/${storageKey}/..`, { recursive: true });
  await fs.writeFile(`uploads/${storageKey}`, 'x');
  await db.collection('trainer_profiles').insertMany([
    { trainerId, userId: ann, published: true },
    { trainerId: `trainer-of-${ben}`, userId: ben, published: true },
  ]);
  for (const name of ['booking_slots', 'trainer_leads', 'trainer_reviews', 'trainer_videos']) {
    await db.collection(name).insertMany(
      [trainerId, `trainer-of-${ben}`].map((id) => ({
        trainerId: id, slotId: id, videoId: id, memberId: 'member', storageKey: id === trainerId ? storageKey : 'none',
      }))
    );
  }
  testFolders.push(`uploads/trainer-videos/test-${process.pid}-${ann}`);
  await db.collection('users').updateOne({ userId: ben }, { $set: { savedTrainerIds: [trainerId, 'other'] } });
  const book = (status: string, when: string) => {
    const bookingId = `${trainerId}-${status}-${when}`;
    const booking = { bookingId, trainerId, memberId: ben, slotId: trainerId, amountPence: 5000, status, startsAt: when, endsAt: when };
    return db.collection('bookings').insertOne(booking).then(() => bookingId);
  };
  return { trainerId, storageKey, book };
}
const profileOf = (userId: string) => db.collection('trainer_profiles').findOne({ userId });

for (const status of ['confirmed', 'pending_payment']) {
  test(`a coach with a ${status} session must cancel it before deleting`, { skip }, async () => {
    const { trainerId, storageKey, book } = await setUpCoach();
    const bookingId = await book(status, future);

    const refused = await call('DELETE', '/auth/delete', ann);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'UPCOMING_SESSIONS');
    assert.equal((await profileOf(ann)).published, true);
    assert.ok(await db.collection('users').findOne({ userId: ann }));
    assert.equal(await db.collection('booking_slots').countDocuments({ trainerId }), 1);
    await fs.access(`uploads/${storageKey}`);

    assert.equal((await call('POST', `/bookings/${bookingId}/cancel`, ann)).status, 200);
    assert.equal((await call('DELETE', '/auth/delete', ann)).status, 204);
    assert.equal(await profileOf(ann), null);
  });
}

for (const status of ['confirmed', 'pending_payment']) {
  test(`a member with a ${status} session must cancel it before deleting`, { skip }, async () => {
    const { trainerId, book } = await setUpCoach();
    const bookingId = await book(status, future);
    await db.collection('booking_slots').updateOne({ trainerId }, { $set: { available: false } });

    const refused = await call('DELETE', '/auth/delete', ben);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'UPCOMING_SESSIONS');
    assert.match(refused.body.message, /cancellation policy/);
    // Ben coaches too, and must still be listed.
    assert.equal((await profileOf(ben)).published, true);
    assert.ok(await db.collection('users').findOne({ userId: ben }));

    assert.equal((await call('POST', `/bookings/${bookingId}/cancel`, ben)).status, 200);
    assert.equal((await db.collection('booking_slots').findOne({ trainerId })).available, true);
    assert.equal((await call('DELETE', '/auth/delete', ben)).status, 204);
    assert.equal((await profileOf(ann)).published, true);
  });
}

test('past and cancelled sessions do not stop a member deleting', { skip }, async () => {
  const { book } = await setUpCoach();
  await book('completed', past);
  await book('confirmed', past);
  await book('cancelled', future);
  assert.equal((await call('DELETE', '/auth/delete', ben)).status, 204);
});

test('deleting a coach removes their coaching data and files, not other coaches', { skip }, async () => {
  const { trainerId, storageKey, book } = await setUpCoach();
  await book('completed', past);
  await book('confirmed', past);
  await book('cancelled', future);

  assert.equal((await call('DELETE', '/auth/delete', ann)).status, 204);
  for (const name of ['trainer_profiles', 'booking_slots', 'trainer_leads', 'trainer_reviews', 'trainer_videos']) {
    assert.equal(await db.collection(name).countDocuments({ trainerId }), 0, name);
    assert.equal(await db.collection(name).countDocuments({ trainerId: `trainer-of-${ben}` }), 1, name);
  }
  assert.equal(await db.collection('bookings').countDocuments({ trainerId }), 3);
  assert.deepEqual((await db.collection('users').findOne({ userId: ben })).savedTrainerIds, ['other']);
  await assert.rejects(fs.access(`uploads/${storageKey}`));
  // The member's booking list still loads without the coach's profile.
  assert.equal((await call('GET', '/bookings/me', ben)).body.bookings.length, 3);
});

test('a coach stays listed if deleting fails', { skip }, async () => {
  await setUpCoach();
  const { deleteAccountByUserId } = await import('../models/accountDeletion.ts');
  const { Collection } = await import('mongodb');
  const original = Collection.prototype.deleteMany;
  Collection.prototype.deleteMany = async () => {
    throw new Error('database trouble');
  };
  try {
    await assert.rejects(deleteAccountByUserId(ann), /database trouble/);
  } finally {
    Collection.prototype.deleteMany = original;
  }
  assert.equal((await profileOf(ann)).published, true);
});

async function stripeEvent(secret: string, event: Json) {
  const payload = JSON.stringify({ id: 'evt_test', object: 'event', ...event });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const res = await realFetch(`${base}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signature },
    body: payload,
  });
  return res.status;
}

test('Stripe webhooks: both secrets work, and coach accounts only change payout status', { skip }, async () => {
  const { trainerId, book } = await setUpCoach();
  const current = { stripeConnectAccountId: `acct_${ann}`, stripeConnectOnboarded: false };
  await db.collection('trainer_profiles').updateOne({ trainerId }, { $set: current });
  const bookingId = await book('pending_payment', future);
  const coachReady = (id: string, ready = true) => ({
    type: 'account.updated',
    account: id,
    data: { object: { id, charges_enabled: ready, payouts_enabled: ready, metadata: { userId: ann } } },
  });
  const paid = { type: 'payment_intent.succeeded', data: { object: { id: 'pi_x', metadata: { bookingId } } } };
  const bookingStatus = async () => (await db.collection('bookings').findOne({ bookingId })).status;

  Object.assign(process.env, {
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_WEBHOOK_SECRET: 'whsec_ours',
    STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_coaches',
  });
  try {
    assert.equal(await stripeEvent('whsec_forged', coachReady(`acct_${ann}`)), 400);
    assert.equal(await stripeEvent('whsec_coaches', coachReady('acct_old')), 200);
    assert.equal((await profileOf(ann)).stripeConnectOnboarded, false);
    assert.equal((await profileOf(ann)).stripeConnectAccountId, `acct_${ann}`);

    assert.equal(await stripeEvent('whsec_coaches', coachReady(`acct_${ann}`)), 200);
    assert.equal((await profileOf(ann)).stripeConnectOnboarded, true);
    assert.equal(await stripeEvent('whsec_coaches', coachReady(`acct_${ann}`, false)), 200);
    assert.equal((await profileOf(ann)).chargesEnabled, false);

    assert.equal(await stripeEvent('whsec_coaches', { ...paid, account: `acct_${ann}` }), 200);
    assert.equal(await bookingStatus(), 'pending_payment');

    // Payments must keep working before the second secret is added.
    delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
    assert.equal(await stripeEvent('whsec_coaches', coachReady(`acct_${ann}`)), 400);
    assert.equal(await stripeEvent('whsec_ours', paid), 200);
    assert.equal(await bookingStatus(), 'confirmed');
  } finally {
    process.env.STRIPE_SECRET_KEY = '';
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  }
});

test('food logs need a login and are only for their owner', { skip }, async () => {
  const entry = { userId: ann, label: 'Toast', cal: 120 };
  assert.equal((await call('POST', '/food/log', null, entry)).status, 401);
  assert.equal((await call('POST', '/food/log', ben, entry)).status, 403);
  assert.equal((await call('POST', '/food/log', ann, entry)).status, 201);
  assert.equal((await call('GET', `/food/log/${ann}`, null)).status, 401);
  assert.equal((await call('GET', `/food/log/${ann}`, ben)).status, 403);
  assert.equal((await call('GET', `/food/log/${ann}`, ann)).body.length, 1);
});

test('calorie preferences need a login and are only for their owner', { skip }, async () => {
  const path = '/preferences/preferences';
  const mine = { userId: ann, currentWeight: 70, activityLevel: 'Light', dailyCalorieIntake: 2000 };
  assert.equal((await call('POST', path, null, mine)).status, 401);
  assert.equal((await call('POST', path, ben, mine)).status, 403);
  assert.equal((await call('POST', path, ann, mine)).status, 201);
  assert.equal((await call('GET', `${path}/${ann}`, null)).status, 401);
  assert.equal((await call('GET', `${path}/${ann}`, ben)).status, 403);
  assert.equal((await call('GET', `${path}/${ann}`, ann)).body.currentWeight, 70);
});

test('the older food analysis route needs a login and Premium', { skip }, async () => {
  const photo = { imageBase64: 'AAAA' };
  assert.equal((await call('POST', '/analyze-food', null, photo)).status, 401);
  assert.equal((await call('GET', '/analyze-food/search?q=egg', null)).status, 401);
  assert.equal((await call('POST', '/analyze-food/correct', null, { foodName: 'egg' })).status, 401);
  assert.equal((await call('POST', '/analyze-food', ann, photo)).status, 402);
  assert.equal(world.aiCalls, 0);
});

test('AI Coach: three free messages, failures not counted', { skip }, async () => {
  assert.equal((await coach(null)).status, 401);

  world.ai = 'fail';
  assert.ok((await coach(ann)).status >= 500);
  world.ai = 'ok';
  assert.equal((await call('GET', '/premium/access', ann)).body.freeGoes.aiCoach.remaining, 3);

  for (const remaining of [2, 1, 0]) {
    assert.equal((await coach(ann)).status, 200);
    assert.equal((await call('GET', '/premium/access', ann)).body.freeGoes.aiCoach.remaining, remaining);
  }
  const blocked = await coach(ann);
  assert.equal(blocked.status, 402);
  assert.equal(blocked.body.code, 'PREMIUM_REQUIRED');
  assert.equal((await coach(ben)).status, 200, 'counted per user');
});

test('ten messages at once still give only three', { skip }, async () => {
  const statuses = (await Promise.all(Array.from({ length: 10 }, () => coach(ann)))).map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 200).length, 3);
  assert.equal(statuses.filter((s) => s === 402).length, 7);
  assert.equal(world.aiCalls, 3);
});

test('calling it Mind mode is not a way round the limit', { skip }, async () => {
  assert.equal((await call('POST', '/chat/generate', ann, { prompt: 'hi', mode: 'mind' })).status, 402);
  assert.equal((await call('POST', '/chat/generate', ann, { prompt: 'hi' })).status, 402);
});

test('exercise sessions have their own daily allowance', { skip }, async () => {
  const prompt = 'Create a focused workout session using ONLY this single exercise: "Squat".';
  for (let i = 0; i < 10; i++) assert.equal((await coach(ann, prompt)).status, 200);
  assert.equal((await coach(ann, prompt)).status, 402);
  assert.equal((await call('GET', '/premium/access', ann)).body.freeGoes.aiCoach.remaining, 3);
});

test('fridge scan: one set of meal ideas, then photos stop too', { skip }, async () => {
  world.ai = 'fail';
  assert.ok((await mealIdeas(ann)).status >= 500);
  world.ai = 'ok';
  assert.equal((await mealIdeas(ann)).status, 200);
  assert.equal((await mealIdeas(ann)).status, 402);
  const photo = { imageBase64: Buffer.alloc(2000, 1).toString('base64'), ingredientIds: ['egg'] };
  assert.equal((await call('POST', '/pantry/scan-photo', ann, photo)).status, 402);
  for (let i = 0; i < 5; i++) {
    assert.equal((await call('POST', '/pantry/scan-photo', ben, photo)).status, 200);
  }
  assert.equal((await call('POST', '/pantry/scan-photo', ben, photo)).status, 402);
  assert.equal((await mealIdeas(ben)).status, 200, 'photos do not use up the meal ideas');
});

test('Form Coach: one analysis, failures not counted', { skip }, async () => {
  world.ai = 'fail';
  assert.ok((await formCoach(ann)) >= 400);
  world.ai = 'ok';
  assert.equal(await formCoach(ann), 200);
  assert.equal(await formCoach(ann), 402);
});

test('subscribers are never counted; expired ones are free users', { skip }, async () => {
  world.expires = { [ann]: future, [ben]: past };
  for (let i = 0; i < 5; i++) assert.equal((await coach(ann)).status, 200);
  assert.equal((await call('POST', '/chat/generate', ann, { prompt: 'hi', mode: 'mind' })).status, 200);
  const access = (await call('GET', '/premium/access', ann)).body;
  assert.deepEqual([access.status, access.freeGoes], ['premium', null]);
  assert.equal((await call('GET', '/premium/access', ben)).body.status, 'free');
});

test('paying takes effect straight away', { skip }, async () => {
  for (let i = 0; i < 3; i++) await coach(ann);
  assert.equal((await coach(ann)).status, 402);
  world.expires[ann] = future;
  assert.equal((await coach(ann)).status, 200);
});

test('RevenueCat being down or not set up never blocks anyone', { skip }, async () => {
  world.revenueCat = 500;
  for (let i = 0; i < 5; i++) assert.equal((await coach(ann)).status, 200);
  assert.equal((await call('GET', '/premium/access', ann)).body.status, 'unknown');

  delete process.env.REVENUECAT_SECRET_KEY;
  assert.equal(await premiumModule.getPremiumStatus(ann), 'not_configured');
  assert.equal((await coach(ann)).status, 200);

  world.revenueCat = 200;
  process.env.REVENUECAT_SECRET_KEY = 'sk_test';
  assert.equal((await call('GET', '/premium/access', ann)).body.freeGoes.aiCoach.remaining, 3);
});

test('a go left held by a crash comes back', { skip }, async () => {
  assert.ok(await usage.holdFreeUse(ann, 'formCoach', 1));
  assert.equal(await usage.holdFreeUse(ann, 'formCoach', 1), null);
  await db
    .collection(usage.FREE_USAGE_COLLECTION)
    .updateOne({ userId: ann }, { $set: { heldUntil: new Date(0) } });
  assert.ok(await usage.holdFreeUse(ann, 'formCoach', 1));
});
