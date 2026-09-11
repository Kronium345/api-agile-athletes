import express from 'express';
import { requireAdminKey } from "../middleware/adminKey.js";
import { listBookingsForTrainer } from "../models/booking.js";
import { getTrainerProfileById, updateTrainerProfileById, } from "../models/trainerProfile.js";
import { getMongoClient, getMongoDbName } from "../config/mongoClient.js";
import { sweepBookings } from "../services/bookingSweeper.js";
import { getPlatformCommissionPercent } from "../services/stripeConnect.js";
import { describeCancellationPolicy } from "../services/bookingPolicy.js";
import { routeParam } from "../utils/routeParams.js";
import { toTrainerDetail } from "../utils/trainerResponse.js";
const router = express.Router();
router.use(requireAdminKey);
/** Moderation queue: every listing with the signals needed to verify or feature it. */
router.get('/trainers', async (req, res) => {
    try {
        const db = getMongoClient().db(getMongoDbName());
        const filter = {};
        if (req.query.published === 'true')
            filter.published = true;
        if (req.query.published === 'false')
            filter.published = false;
        if (req.query.verified === 'false')
            filter.verified = { $ne: true };
        if (req.query.verified === 'true')
            filter.verified = true;
        if (req.query.featured === 'true')
            filter.featured = true;
        const limit = Math.min(Number(req.query.limit) || 50, 200);
        const trainers = await db
            .collection('trainer_profiles')
            .find(filter)
            .sort({ createdAt: -1 })
            .limit(limit)
            .toArray();
        return res.json({
            success: true,
            count: trainers.length,
            trainers: trainers.map((t) => ({
                trainerId: t.trainerId,
                userId: t.userId,
                displayName: t.displayName,
                gymName: t.gymName,
                postcode: t.postcode,
                qualifications: t.qualifications,
                priceFrom: t.priceFrom,
                published: Boolean(t.published),
                verified: Boolean(t.verified),
                featured: Boolean(t.featured),
                stripeConnectOnboarded: Boolean(t.stripeConnectOnboarded),
                chargesEnabled: Boolean(t.chargesEnabled),
                payoutsEnabled: Boolean(t.payoutsEnabled),
                ratingAvg: t.ratingAvg,
                reviewCount: t.reviewCount,
                createdAt: t.createdAt,
            })),
        });
    }
    catch (error) {
        console.error('GET /admin/trainers error:', error);
        return res.status(500).json({ success: false, error: 'Failed to list trainers' });
    }
});
/**
 * Set the trust and placement flags a trainer cannot set for themselves.
 *
 * `verified` is the badge members read as "we checked their insurance and quals",
 * and `featured` is paid or editorial placement, so both stay admin-only.
 */
router.put('/trainers/:trainerId/flags', async (req, res) => {
    try {
        const trainerId = routeParam(req.params.trainerId);
        const trainer = await getTrainerProfileById(trainerId);
        if (!trainer) {
            return res.status(404).json({ success: false, error: 'Trainer not found' });
        }
        const body = req.body;
        const updates = {};
        for (const key of ['verified', 'featured', 'published']) {
            if (typeof body[key] === 'boolean')
                updates[key] = body[key];
        }
        if (!Object.keys(updates).length) {
            return res.status(400).json({
                success: false,
                error: 'Provide at least one of verified, featured, published',
            });
        }
        const updated = await updateTrainerProfileById(trainerId, updates);
        console.log(`[admin] trainer ${trainerId} flags updated:`, updates);
        return res.json({ success: true, trainer: updated ? toTrainerDetail(updated) : null });
    }
    catch (error) {
        console.error('PUT /admin/trainers/:trainerId/flags error:', error);
        return res.status(500).json({ success: false, error: 'Failed to update trainer' });
    }
});
/** Bookings for one trainer, for support requests and payout questions. */
router.get('/trainers/:trainerId/bookings', async (req, res) => {
    try {
        const trainerId = routeParam(req.params.trainerId);
        const bookings = await listBookingsForTrainer(trainerId);
        const grossPence = bookings
            .filter((b) => b.status === 'confirmed' || b.status === 'completed')
            .reduce((sum, b) => sum + b.amountPence - (b.refundedPence ?? 0), 0);
        const commissionPence = bookings
            .filter((b) => b.status === 'confirmed' || b.status === 'completed')
            .reduce((sum, b) => sum + b.platformFeePence, 0);
        return res.json({
            success: true,
            bookings,
            totals: { grossPence, commissionPence, count: bookings.length },
        });
    }
    catch (error) {
        console.error('GET /admin/trainers/:trainerId/bookings error:', error);
        return res.status(500).json({ success: false, error: 'Failed to list bookings' });
    }
});
/** Force the abandoned-checkout sweep instead of waiting for the interval. */
router.post('/bookings/sweep', async (_req, res) => {
    try {
        const result = await sweepBookings();
        return res.json({ success: true, ...result });
    }
    catch (error) {
        console.error('POST /admin/bookings/sweep error:', error);
        return res.status(500).json({ success: false, error: 'Sweep failed' });
    }
});
/**
 * Delete the demo trainers the old startup seeder inserted.
 *
 * The seeder is off now, but any database it already ran against still holds those
 * five fake listings, and they would appear to real members as bookable coaches.
 * Matches authProvider:seed and seed @example.local users tied to known names.
 */
router.post('/trainers/purge-seed', async (_req, res) => {
    try {
        const db = getMongoClient().db(getMongoDbName());
        const seedDisplayNames = [
            'Alex Morgan',
            'Jordan Lee',
            'Sam Patel',
            'Taylor Brooks',
            'Casey Wright',
        ];
        const seedUsers = await db
            .collection('users')
            .find({
            $or: [
                { authProvider: 'seed' },
                { email: /@example\.local$/i },
            ],
        })
            .toArray();
        const seedUserIds = new Set(seedUsers.map((u) => u.userId));
        const candidates = await db
            .collection('trainer_profiles')
            .find({
            $or: [
                { userId: { $in: [...seedUserIds] } },
                { displayName: { $in: seedDisplayNames } },
            ],
        })
            .toArray();
        const seedTrainers = candidates.filter((t) => seedUserIds.has(t.userId) ||
            (seedDisplayNames.includes(t.displayName) &&
                t.stripeConnectOnboarded !== true));
        // Only delete name-matched profiles when the linked user is clearly a seed.
        const safeTrainers = seedTrainers.filter((t) => seedUserIds.has(t.userId));
        const seedTrainerIds = safeTrainers.map((t) => t.trainerId);
        const relatedUserIds = [...seedUserIds];
        const slotsDeleted = seedTrainerIds.length
            ? (await db
                .collection('booking_slots')
                .deleteMany({ trainerId: { $in: seedTrainerIds } })).deletedCount
            : 0;
        const reviewsDeleted = seedTrainerIds.length
            ? (await db
                .collection('trainer_reviews')
                .deleteMany({ trainerId: { $in: seedTrainerIds } })).deletedCount
            : 0;
        const trainersDeleted = seedTrainerIds.length
            ? (await db
                .collection('trainer_profiles')
                .deleteMany({ trainerId: { $in: seedTrainerIds } })).deletedCount
            : 0;
        const usersDeleted = relatedUserIds.length
            ? (await db
                .collection('users')
                .deleteMany({ userId: { $in: relatedUserIds } })).deletedCount
            : 0;
        console.log('[admin] purged seed trainers:', {
            trainersDeleted,
            usersDeleted,
            slotsDeleted,
            reviewsDeleted,
        });
        return res.json({
            success: true,
            trainersDeleted,
            usersDeleted,
            slotsDeleted,
            reviewsDeleted,
            trainerIds: seedTrainerIds,
            names: safeTrainers.map((t) => t.displayName),
        });
    }
    catch (error) {
        console.error('POST /admin/trainers/purge-seed error:', error);
        return res.status(500).json({ success: false, error: 'Purge failed' });
    }
});
/** Config check for a deploy: is this environment actually able to take money? */
router.get('/marketplace/health', async (_req, res) => {
    try {
        const db = getMongoClient().db(getMongoDbName());
        const [publishedTrainers, payableTrainers, seedUsers, futureSlots] = await Promise.all([
            db.collection('trainer_profiles').countDocuments({ published: true }),
            db.collection('trainer_profiles').countDocuments({
                published: true,
                stripeConnectOnboarded: true,
                chargesEnabled: true,
            }),
            db.collection('users').countDocuments({ authProvider: 'seed' }),
            db
                .collection('booking_slots')
                .countDocuments({ available: true, startsAt: { $gte: new Date().toISOString() } }),
        ]);
        const stripeKey = process.env.STRIPE_SECRET_KEY?.trim() || '';
        return res.json({
            success: true,
            stripe: {
                configured: Boolean(stripeKey),
                mode: stripeKey.startsWith('sk_live')
                    ? 'live'
                    : stripeKey.startsWith('sk_test')
                        ? 'test'
                        : stripeKey
                            ? 'unknown'
                            : 'none',
                webhookConfigured: Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim()),
            },
            commissionPercent: getPlatformCommissionPercent(),
            cancellationPolicy: describeCancellationPolicy(),
            trainers: { publishedTrainers, payableTrainers, seedUsersRemaining: seedUsers },
            bookableSlots: futureSlots,
        });
    }
    catch (error) {
        console.error('GET /admin/marketplace/health error:', error);
        return res.status(500).json({ success: false, error: 'Health check failed' });
    }
});
export default router;
