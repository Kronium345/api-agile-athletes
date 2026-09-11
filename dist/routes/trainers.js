import express from 'express';
import transporter, { accountEmail, isEmailConfigured } from "../config/nodemailer.js";
import { authenticate } from "../middleware/auth.js";
import { requireTrainer, } from "../middleware/trainer.js";
import { listBookingsForTrainer } from "../models/booking.js";
import { addTrainerSlots, deleteTrainerSlot, listAvailableSlots, listSlotsForTrainer, pruneExpiredSlots, replaceTrainerSlots, } from "../models/bookingSlot.js";
import { createTrainerLead, listLeadsForTrainer, updateLeadStatus, } from "../models/trainerLead.js";
import { createTrainerProfile, ensureTrainerProfileIndexes, getTrainerProfileById, getTrainerProfileByUserId, getTrainersByIds, listPublishedTrainers, recomputeTrainerRating, updateTrainerProfile, } from "../models/trainerProfile.js";
import { createTrainerReview, ensureTrainerReviewIndexes, getReviewByMember, getReviewsForTrainer, } from "../models/trainerReview.js";
import { addSavedTrainer, addTrainerRole, getUserById, getUsersByIds, removeSavedTrainer, } from "../models/user.js";
import { createAccountLink, getConnectStatus, getFrontendUrl, getOrCreateConnectAccount, getStripe, } from "../services/stripeConnect.js";
import { describeCancellationPolicy } from "../services/bookingPolicy.js";
import { matchTrainers } from "../services/trainerMatch.js";
import { geocodeUkPostcode, toGeoPoint } from "../utils/geocode.js";
import { routeParam } from "../utils/routeParams.js";
import { getDisplayName, toPublicUserCard } from "../utils/userDisplay.js";
import { toBookingSlotResponse } from "../utils/bookingResponse.js";
import { toTrainerDetail, toTrainerListItem } from "../utils/trainerResponse.js";
import trainerContentRoutes from "./trainerContent.js";
const ACTIVE_BOOKING_STATUSES = new Set(['pending_payment', 'confirmed', 'completed']);
const router = express.Router();
router.use(async (_req, _res, next) => {
    try {
        await ensureTrainerProfileIndexes();
        await ensureTrainerReviewIndexes();
        next();
    }
    catch (err) {
        next(err);
    }
});
// --- Static paths before :id ---
router.get('/saved', authenticate, async (req, res) => {
    try {
        const user = await getUserById(req.userId);
        const ids = user?.savedTrainerIds || [];
        const trainers = await getTrainersByIds(ids);
        const ordered = ids
            .map((id) => trainers.find((t) => t.trainerId === id))
            .filter(Boolean)
            .map((t) => toTrainerListItem(t));
        return res.json({ success: true, trainers: ordered });
    }
    catch (error) {
        console.error('GET /trainers/saved error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch saved trainers' });
    }
});
router.get('/leads', authenticate, requireTrainer, async (req, res) => {
    try {
        const leads = await listLeadsForTrainer(req.trainerProfile.trainerId);
        return res.json({ success: true, leads });
    }
    catch (error) {
        console.error('GET /trainers/leads error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch leads' });
    }
});
/**
 * Members linked to this trainer via bookings (and optionally leads).
 * Used by the coach video library to pick / auto-assign assignees.
 */
router.get('/me/clients', authenticate, requireTrainer, async (req, res) => {
    try {
        const trainerId = req.trainerProfile.trainerId;
        const [bookings, leads] = await Promise.all([
            listBookingsForTrainer(trainerId),
            listLeadsForTrainer(trainerId),
        ]);
        const fromBooking = new Set();
        for (const b of bookings) {
            if (ACTIVE_BOOKING_STATUSES.has(b.status) && b.memberId) {
                fromBooking.add(b.memberId);
            }
        }
        const leadNameByMember = new Map();
        const fromLead = new Set();
        for (const lead of leads) {
            if (!lead.memberId)
                continue;
            fromLead.add(lead.memberId);
            if (lead.memberName?.trim()) {
                leadNameByMember.set(lead.memberId, lead.memberName.trim());
            }
        }
        const allIds = [...new Set([...fromBooking, ...fromLead])];
        const users = await getUsersByIds(allIds);
        const userById = new Map(users.map((u) => [u.userId, u]));
        const clients = allIds.map((userId) => {
            const user = userById.get(userId);
            const card = user
                ? toPublicUserCard(user)
                : {
                    userId,
                    displayName: leadNameByMember.get(userId) || 'Member',
                    avatarLetter: (leadNameByMember.get(userId) || 'M').charAt(0).toUpperCase(),
                    avatar: null,
                };
            const sources = [];
            if (fromBooking.has(userId))
                sources.push('booking');
            if (fromLead.has(userId))
                sources.push('lead');
            return {
                ...card,
                sources,
                /** Prefer auto-select when they have a booking with this trainer. */
                autoAssign: fromBooking.has(userId),
            };
        });
        clients.sort((a, b) => {
            if (a.autoAssign !== b.autoAssign)
                return a.autoAssign ? -1 : 1;
            return a.displayName.localeCompare(b.displayName);
        });
        return res.json({ success: true, clients });
    }
    catch (error) {
        console.error('GET /trainers/me/clients error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch clients' });
    }
});
router.put('/leads/:leadId', authenticate, requireTrainer, async (req, res) => {
    try {
        const leadId = routeParam(req.params.leadId);
        const { status } = req.body;
        if (status !== 'read' && status !== 'replied') {
            return res.status(400).json({ success: false, error: 'status must be read or replied' });
        }
        const lead = await updateLeadStatus(leadId, req.trainerProfile.trainerId, status);
        if (!lead) {
            return res.status(404).json({ success: false, error: 'Lead not found' });
        }
        return res.json({ success: true, lead });
    }
    catch (error) {
        console.error('PUT /trainers/leads/:leadId error:', error);
        return res.status(500).json({ success: false, error: 'Failed to update lead' });
    }
});
router.post('/match', authenticate, async (req, res) => {
    try {
        const { goal, budget, postcode, trainingStyle, experience } = req.body;
        if (!goal?.trim()) {
            return res.status(400).json({ success: false, error: 'goal is required' });
        }
        const result = await matchTrainers({
            userId: req.userId,
            goal: goal.trim(),
            budget,
            postcode,
            trainingStyle,
            experience,
        });
        return res.json({ success: true, ...result });
    }
    catch (error) {
        console.error('POST /trainers/match error:', error);
        return res.status(500).json({ success: false, error: 'Failed to match trainers' });
    }
});
router.get('/stripe-connect/status', authenticate, requireTrainer, async (req, res) => {
    try {
        const status = await getConnectStatus(req.userId);
        return res.json({ success: true, ...status });
    }
    catch (error) {
        console.error('GET stripe-connect/status error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch Stripe status' });
    }
});
router.post('/stripe-connect/onboard', authenticate, requireTrainer, async (req, res) => {
    try {
        if (!getStripe()) {
            return res.status(503).json({ success: false, error: 'Stripe is not configured' });
        }
        const accountId = await getOrCreateConnectAccount(req.trainerProfile);
        const url = await createAccountLink(accountId);
        return res.json({ success: true, url });
    }
    catch (error) {
        const err = error;
        console.error('POST stripe-connect/onboard error:', err);
        return res.status(500).json({ success: false, error: err.message || 'Onboarding failed' });
    }
});
router.get('/stripe-connect/callback', (_req, res) => {
    const frontend = getFrontendUrl();
    res.redirect(`${frontend}/trainer/stripe/return`);
});
router.get('/me', authenticate, async (req, res) => {
    try {
        const profile = await getTrainerProfileByUserId(req.userId);
        if (!profile) {
            return res.status(404).json({ success: false, error: 'Trainer profile not found' });
        }
        return res.json({ success: true, trainer: toTrainerDetail(profile) });
    }
    catch (error) {
        console.error('GET /trainers/me error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch profile' });
    }
});
router.post('/profile', authenticate, async (req, res) => {
    try {
        const existing = await getTrainerProfileByUserId(req.userId);
        if (existing) {
            return res.status(409).json({
                success: false,
                error: 'Trainer profile already exists',
                trainer: toTrainerDetail(existing),
            });
        }
        const body = req.body;
        const displayName = String(body.displayName || '').trim();
        const bio = String(body.bio || '').trim();
        const gymName = String(body.gymName || '').trim();
        const postcode = String(body.postcode || '').trim();
        if (!displayName || !gymName || !postcode) {
            return res.status(400).json({
                success: false,
                error: 'displayName, gymName, and postcode are required',
            });
        }
        let location = undefined;
        const geo = await geocodeUkPostcode(postcode);
        if (geo) {
            location = toGeoPoint(geo.lat, geo.lng);
        }
        const profile = await createTrainerProfile({
            userId: req.userId,
            displayName,
            bio,
            qualifications: Array.isArray(body.qualifications) ? body.qualifications : [],
            specialties: Array.isArray(body.specialties) ? body.specialties : [],
            gymName,
            postcode: geo?.postcode || postcode,
            location,
            priceFrom: typeof body.priceFrom === 'number' ? body.priceFrom : undefined,
            priceUnit: body.priceUnit || 'session',
            instagram: typeof body.instagram === 'string' ? body.instagram : undefined,
            availabilityNotes: typeof body.availabilityNotes === 'string' ? body.availabilityNotes : undefined,
            published: Boolean(body.published),
        });
        await addTrainerRole(req.userId);
        return res.status(201).json({
            success: true,
            message: 'Trainer profile created',
            trainer: toTrainerDetail(profile),
        });
    }
    catch (error) {
        console.error('POST /trainers/profile error:', error);
        return res.status(500).json({ success: false, error: 'Failed to create profile' });
    }
});
router.put('/profile', authenticate, requireTrainer, async (req, res) => {
    try {
        const body = req.body;
        const updates = {};
        const stringFields = [
            'displayName',
            'bio',
            'gymName',
            'postcode',
            'instagram',
            'availabilityNotes',
        ];
        for (const field of stringFields) {
            if (typeof body[field] === 'string')
                updates[field] = body[field];
        }
        if (Array.isArray(body.qualifications))
            updates.qualifications = body.qualifications;
        if (Array.isArray(body.specialties))
            updates.specialties = body.specialties;
        if (typeof body.priceFrom === 'number')
            updates.priceFrom = body.priceFrom;
        if (body.priceUnit === 'session' || body.priceUnit === 'hour' || body.priceUnit === 'month') {
            updates.priceUnit = body.priceUnit;
        }
        if (typeof body.published === 'boolean')
            updates.published = body.published;
        if (typeof body.postcode === 'string' && body.postcode.trim()) {
            const geo = await geocodeUkPostcode(body.postcode);
            if (geo) {
                updates.postcode = geo.postcode;
                updates.location = toGeoPoint(geo.lat, geo.lng);
            }
        }
        const profile = await updateTrainerProfile(req.userId, updates);
        return res.json({
            success: true,
            message: 'Profile updated',
            trainer: profile ? toTrainerDetail(profile) : null,
        });
    }
    catch (error) {
        console.error('PUT /trainers/profile error:', error);
        return res.status(500).json({ success: false, error: 'Failed to update profile' });
    }
});
/** Reject anything that isn't a future, well-ordered, sanely-sized session. */
function parseSlots(raw) {
    if (!Array.isArray(raw))
        return { error: 'slots array is required' };
    if (raw.length > 200)
        return { error: 'Too many slots (max 200)' };
    const now = Date.now();
    const slots = [];
    for (const entry of raw) {
        if (typeof entry?.startsAt !== 'string' || typeof entry?.endsAt !== 'string') {
            return { error: 'Each slot needs startsAt and endsAt ISO strings' };
        }
        const start = new Date(entry.startsAt);
        const end = new Date(entry.endsAt);
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
            return { error: 'Slot dates must be valid ISO timestamps' };
        }
        if (end.getTime() <= start.getTime()) {
            return { error: 'Slot endsAt must be after startsAt' };
        }
        const minutes = (end.getTime() - start.getTime()) / 60000;
        if (minutes < 15 || minutes > 480) {
            return { error: 'Slots must be between 15 minutes and 8 hours' };
        }
        if (end.getTime() < now) {
            return { error: 'Slots cannot be in the past' };
        }
        slots.push({ startsAt: start.toISOString(), endsAt: end.toISOString() });
    }
    // Overlapping slots would let two members book the same hour.
    const sorted = [...slots].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    for (let i = 1; i < sorted.length; i += 1) {
        if (sorted[i].startsAt < sorted[i - 1].endsAt) {
            return { error: 'Slots cannot overlap' };
        }
    }
    return { slots };
}
/** The trainer's own future slots, booked ones included, for the availability editor. */
router.get('/me/availability', authenticate, requireTrainer, async (req, res) => {
    try {
        const trainerId = req.trainerProfile.trainerId;
        await pruneExpiredSlots(trainerId);
        const slots = await listSlotsForTrainer(trainerId);
        return res.json({ success: true, slots: slots.map(toBookingSlotResponse) });
    }
    catch (error) {
        console.error('GET /trainers/me/availability error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch availability' });
    }
});
const putAvailability = async (req, res) => {
    try {
        const parsed = parseSlots(req.body?.slots);
        if ('error' in parsed) {
            return res.status(400).json({ success: false, error: parsed.error });
        }
        const saved = await replaceTrainerSlots(req.trainerProfile.trainerId, parsed.slots);
        return res.json({ success: true, slots: saved.map(toBookingSlotResponse) });
    }
    catch (error) {
        console.error('PUT /trainers/availability error:', error);
        return res.status(500).json({ success: false, error: 'Failed to update availability' });
    }
};
router.put('/availability', authenticate, requireTrainer, putAvailability);
router.put('/me/availability', authenticate, requireTrainer, putAvailability);
/** Append slots without disturbing what's already published. */
router.post('/me/availability', authenticate, requireTrainer, async (req, res) => {
    try {
        const parsed = parseSlots(req.body?.slots);
        if ('error' in parsed) {
            return res.status(400).json({ success: false, error: parsed.error });
        }
        const saved = await addTrainerSlots(req.trainerProfile.trainerId, parsed.slots);
        return res.status(201).json({ success: true, slots: saved.map(toBookingSlotResponse) });
    }
    catch (error) {
        console.error('POST /trainers/me/availability error:', error);
        return res.status(500).json({ success: false, error: 'Failed to add availability' });
    }
});
router.delete('/me/availability/:slotId', authenticate, requireTrainer, async (req, res) => {
    try {
        const slotId = routeParam(req.params.slotId);
        const outcome = await deleteTrainerSlot(req.trainerProfile.trainerId, slotId);
        if (outcome === 'missing') {
            return res.status(404).json({ success: false, error: 'Slot not found' });
        }
        if (outcome === 'booked') {
            return res.status(409).json({
                success: false,
                error: 'That slot is booked — cancel the booking first',
            });
        }
        const slots = await listSlotsForTrainer(req.trainerProfile.trainerId);
        return res.json({ success: true, slots: slots.map(toBookingSlotResponse) });
    }
    catch (error) {
        console.error('DELETE /trainers/me/availability error:', error);
        return res.status(500).json({ success: false, error: 'Failed to remove slot' });
    }
});
router.use(trainerContentRoutes);
router.get('/', async (req, res) => {
    try {
        const specialty = typeof req.query.specialty === 'string' ? req.query.specialty : undefined;
        const q = typeof req.query.q === 'string' ? req.query.q : undefined;
        const gymName = typeof req.query.gymName === 'string' ? req.query.gymName : undefined;
        const postcode = typeof req.query.postcode === 'string' ? req.query.postcode : undefined;
        const radiusKm = typeof req.query.radiusKm === 'string' ? Number(req.query.radiusKm) : undefined;
        const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 20;
        let nearLat;
        let nearLng;
        if (postcode && radiusKm && radiusKm > 0) {
            const geo = await geocodeUkPostcode(postcode);
            if (geo) {
                nearLat = geo.lat;
                nearLng = geo.lng;
            }
        }
        const results = await listPublishedTrainers({
            specialty,
            q,
            gymName,
            nearLat,
            nearLng,
            radiusKm,
            limit,
        });
        const trainers = results.map((t) => toTrainerListItem(t, { distanceKm: t.distanceKm }));
        return res.json({ success: true, trainers });
    }
    catch (error) {
        console.error('GET /trainers error:', error);
        return res.status(500).json({ success: false, error: 'Failed to list trainers' });
    }
});
router.post('/:id/save', authenticate, async (req, res) => {
    try {
        const trainerId = routeParam(req.params.id);
        const trainer = await getTrainerProfileById(trainerId);
        if (!trainer?.published) {
            return res.status(404).json({ success: false, error: 'Trainer not found' });
        }
        await addSavedTrainer(req.userId, trainerId);
        return res.json({ success: true, message: 'Trainer saved' });
    }
    catch (error) {
        console.error('POST /trainers/:id/save error:', error);
        return res.status(500).json({ success: false, error: 'Failed to save trainer' });
    }
});
router.delete('/:id/save', authenticate, async (req, res) => {
    try {
        const trainerId = routeParam(req.params.id);
        await removeSavedTrainer(req.userId, trainerId);
        return res.json({ success: true, message: 'Trainer removed from saved' });
    }
    catch (error) {
        console.error('DELETE /trainers/:id/save error:', error);
        return res.status(500).json({ success: false, error: 'Failed to unsave trainer' });
    }
});
router.post('/:id/contact-request', authenticate, async (req, res) => {
    try {
        const trainerId = routeParam(req.params.id);
        const trainer = await getTrainerProfileById(trainerId);
        if (!trainer?.published) {
            return res.status(404).json({ success: false, error: 'Trainer not found' });
        }
        const { message, goal, budget } = req.body;
        if (!message?.trim()) {
            return res.status(400).json({ success: false, error: 'message is required' });
        }
        const member = req.user;
        const memberName = getDisplayName(member);
        const lead = await createTrainerLead({
            trainerId,
            memberId: req.userId,
            memberName,
            message: message.trim(),
            goal,
            budget,
        });
        if (isEmailConfigured()) {
            const trainerUser = await getUserById(trainer.userId);
            if (trainerUser?.email) {
                transporter
                    .sendMail({
                    from: accountEmail,
                    to: trainerUser.email,
                    subject: `New training enquiry from ${memberName}`,
                    text: `${memberName} sent a message:\n\n${message.trim()}\n\nGoal: ${goal || '—'}\nBudget: ${budget || '—'}`,
                })
                    .catch((err) => console.warn('[trainers] lead email failed:', err.message));
            }
        }
        return res.status(201).json({ success: true, lead });
    }
    catch (error) {
        console.error('POST contact-request error:', error);
        return res.status(500).json({ success: false, error: 'Failed to send contact request' });
    }
});
router.get('/:id/reviews', async (req, res) => {
    try {
        const trainerId = routeParam(req.params.id);
        const reviews = await getReviewsForTrainer(trainerId);
        return res.json({ success: true, reviews });
    }
    catch (error) {
        console.error('GET reviews error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch reviews' });
    }
});
router.post('/:id/reviews', authenticate, async (req, res) => {
    try {
        const trainerId = routeParam(req.params.id);
        const trainer = await getTrainerProfileById(trainerId);
        if (!trainer?.published) {
            return res.status(404).json({ success: false, error: 'Trainer not found' });
        }
        const { rating, text } = req.body;
        if (!rating || rating < 1 || rating > 5 || !Number.isInteger(rating)) {
            return res.status(400).json({ success: false, error: 'rating must be an integer 1-5' });
        }
        if (!text?.trim()) {
            return res.status(400).json({ success: false, error: 'text is required' });
        }
        const existing = await getReviewByMember(trainerId, req.userId);
        if (existing) {
            return res.status(409).json({ success: false, error: 'You have already reviewed this trainer' });
        }
        const review = await createTrainerReview({
            trainerId,
            memberId: req.userId,
            displayName: getDisplayName(req.user),
            rating,
            text: text.trim(),
        });
        await recomputeTrainerRating(trainerId);
        return res.status(201).json({ success: true, review });
    }
    catch (error) {
        console.error('POST review error:', error);
        return res.status(500).json({ success: false, error: 'Failed to submit review' });
    }
});
router.get('/:id/availability', async (req, res) => {
    try {
        const trainerId = routeParam(req.params.id);
        const trainer = await getTrainerProfileById(trainerId);
        if (!trainer?.published) {
            return res.status(404).json({ success: false, error: 'Trainer not found' });
        }
        await pruneExpiredSlots(trainerId);
        const slots = await listAvailableSlots(trainerId);
        return res.json({
            success: true,
            slots: slots.map(toBookingSlotResponse),
            // The booking screen prices from this instead of assuming a flat rate.
            sessionPricePence: Math.round((trainer.priceFrom || 50) * 100),
            currency: 'gbp',
            priceUnit: trainer.priceUnit,
            acceptsPayments: Boolean(trainer.stripeConnectOnboarded && trainer.chargesEnabled && trainer.stripeConnectAccountId),
            policy: describeCancellationPolicy(),
        });
    }
    catch (error) {
        console.error('GET availability error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch availability' });
    }
});
router.get('/:id', async (req, res) => {
    try {
        const trainerId = routeParam(req.params.id);
        const profile = await getTrainerProfileById(trainerId);
        if (!profile?.published) {
            return res.status(404).json({ success: false, error: 'Trainer not found' });
        }
        return res.json({ success: true, trainer: toTrainerDetail(profile) });
    }
    catch (error) {
        console.error('GET /trainers/:id error:', error);
        return res.status(500).json({ success: false, error: 'Failed to fetch trainer' });
    }
});
export default router;
