import './config/instrument.ts';
import cors from 'cors';
import express from 'express';
import * as Sentry from '@sentry/node';
import { connectToMongo } from './config/mongoClient.ts';
import {
  checkFoodVisionReady,
  getFoodVisionProvider,
} from './services/foodVisionClient.ts';
import { getNutritionProvider } from './services/foodService.ts';
import { isFitveteConfigured } from './services/fitveteClient.ts';
import { isGeminiConfigured } from './services/geminiFoodVision.ts';
import { ensureQuizDataSeeded, getQuizBootstrapStatus } from './services/quizBootstrap.ts';
// import { ensureTrainerDataSeeded } from './services/trainerBootstrap.ts';
import { buildDeleteAccountPlayStoreHtml } from './deleteAccountPage.ts';
import { verifyEmailTransport } from './config/nodemailer.ts';
import { welcomeEmailLogoUrl } from './utils/send-email.ts';
import { ensureUserIndexes } from './models/user.ts';
import { ensureTrainerProfileIndexes } from './models/trainerProfile.ts';
import { ensureFitnessGroupIndexes } from './models/fitnessGroup.ts';
import { ensureStepHistoryIndexes } from './models/stepHistory.ts';
import { ensurePerformanceCheckinIndexes } from './models/performanceCheckin.ts';
import { ensureTrainerReviewIndexes } from './models/trainerReview.ts';
import { ensureBookingIndexes } from './models/booking.ts';
import { ensureBookingSlotIndexes } from './models/bookingSlot.ts';
import { startBookingSweeper } from './services/bookingSweeper.ts';
import { isAdminApiConfigured } from './middleware/adminKey.ts';
import { describeCancellationPolicy } from './services/bookingPolicy.ts';
import { getPlatformCommissionPercent, getStripe } from './services/stripeConnect.ts';

import analyzeFoodRoutes from './routes/analyzeFood.ts';
import aiChatRoutes from './routes/aiChat.ts';
import activityRoutes from './routes/activity.ts';
import caloriePreferencesRoutes from './routes/caloriePreferences.ts';
import foodLogRoutes from './routes/foodLog.ts';
import foodScanRoutes from './routes/foodScan.ts';
import authRoutes from './routes/auth.ts';
import quizRoutes from './routes/quiz.ts';
import exerciseRecognitionRoutes from './routes/exerciseRecognition.ts';
import exercisesRoutes from './routes/exercises.ts';
import favoritesRoutes from './routes/favorites.ts';
import historyRoutes from './routes/history.ts';
import stepsRoutes from './routes/steps.ts';
import userRoutes from './routes/user.ts';
import userStatsRoutes from './routes/userStats.ts';
import adminRoutes from './routes/admin.ts';
import bookingsRoutes from './routes/bookings.ts';
import communityRoutes from './routes/community.ts';
import stripeWebhookRoutes from './routes/stripeWebhook.ts';
import trainersRoutes from './routes/trainers.ts';
import workflowRoutes from './routes/workflow.ts';
import formCoachRoutes from './routes/formCoach.ts';
import bodyScanRoutes from './routes/bodyScan.ts';
import performanceRoutes from './routes/performance.ts';
import recoveryRoutes from './routes/recovery.ts';
import pantryRoutes from './routes/pantry.ts';
import premiumRoutes from './routes/premium.ts';
import { ensureFreeUsageIndexes } from './models/freeUsage.ts';
import { isPremiumCheckConfigured } from './services/premium.ts';
import { checkBodyScanReady, checkFormCoachReady } from './services/formCoachClient.ts';
import {
  getTrainerVideoStorageProvider,
  isTrainerVideoStorageReady,
} from './services/trainerVideoStorage.ts';
import { logQstashStartup } from './utils/upstashEnv.ts';
import { ensureBodyScanIndexes } from './models/bodyScan.ts';
import { ensureRecoverySessionIndexes } from './models/recoverySession.ts';
import { ensurePantryIndexes } from './models/pantry.ts';

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());

// Stripe webhooks need raw body — register before JSON parser
app.use('/webhooks/stripe', express.raw({ type: 'application/json' }), stripeWebhookRoutes);

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true }));

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'API is running' });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'Server is running' });
});

/** Google Play–style public URL: browser GET must return HTML, not JSON. */
app.get('/delete-account', (_req, res) => {
  res.type('html').send(buildDeleteAccountPlayStoreHtml());
});

app.use('/auth', authRoutes);
app.use('/chat', aiChatRoutes);
app.use('/quiz', quizRoutes);
app.use('/food', foodLogRoutes);
app.use('/foodScan', foodScanRoutes);
app.use('/preferences', caloriePreferencesRoutes);
app.use('/analyze-food', analyzeFoodRoutes);
app.use('/api/steps', stepsRoutes);
app.use('/api/exercises', exercisesRoutes);
app.use('/api/exercise-recognition', exerciseRecognitionRoutes);
app.use('/api/form-coach', formCoachRoutes);
app.use('/api/body-scan', bodyScanRoutes);
app.use('/history', historyRoutes);
app.use('/favorites', favoritesRoutes);
app.use('/user', userRoutes);
app.use('/user-stats', userStatsRoutes);
app.use('/workflow', workflowRoutes);
app.use('/activity', activityRoutes);
app.use('/trainers', trainersRoutes);
app.use('/bookings', bookingsRoutes);
app.use('/admin', adminRoutes);
app.use('/community', communityRoutes);
app.use('/performance', performanceRoutes);
app.use('/recovery', recoveryRoutes);
app.use('/pantry', pantryRoutes);
app.use('/premium', premiumRoutes);
app.use('/uploads', express.static('uploads'));

/**
 * Food thumbnails, served from our own origin.
 *
 * Serving these ourselves is what makes them work on Android: Wikimedia answers 403
 * to the User-Agent React Native's image loader sends, which is why these images had
 * to be proxied while they lived upstream.
 *
 * Cached for a week with ETag revalidation rather than marked immutable, since the
 * filenames are concept names and a rebuilt image reuses its path.
 * Attribution for every file is in public/food-images/credits.json.
 */
app.use('/food-images', express.static('public/food-images', { maxAge: '7d' }));

Sentry.setupExpressErrorHandler(app);

app.use((err: any, req: any, res: any, next: any) => {
  console.error('Error:', err);
  res.status(500).json({
    success: false,
    message: 'Internal server error',
    error: process.env.NODE_ENV === 'development' ? err.message : undefined,
  });
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'Route not found',
  });
});

async function startServer() {
  try {
    // Without it nobody can sign in, so stop the deploy here and leave the old one running.
    if (!process.env.JWT_SECRET?.trim()) {
      throw new Error('JWT_SECRET is required');
    }
    if (process.env.JWT_SECRET.trim() === 'jwt-secret') {
      console.warn('[auth] JWT_SECRET is the example value, so anyone could forge a login. Change it.');
    }
    if (!isPremiumCheckConfigured()) {
      console.warn('[premium] REVENUECAT_SECRET_KEY missing: only the app checks Premium, and free goes are off');
    }

    await connectToMongo();
    await ensureUserIndexes();
    await ensureTrainerProfileIndexes();
    await ensureTrainerReviewIndexes();
    await ensureBookingIndexes();
    await ensureBookingSlotIndexes();
    await ensureFitnessGroupIndexes();
    await ensureStepHistoryIndexes();
    await ensurePerformanceCheckinIndexes();
    await ensureBodyScanIndexes();
    await ensureRecoverySessionIndexes();
    await ensurePantryIndexes();
    await ensureFreeUsageIndexes();
    verifyEmailTransport();
    const welcomeLogo = welcomeEmailLogoUrl();
    if (welcomeLogo) {
      console.log('[email] welcome logo enabled');
    } else if (process.env.WELCOME_EMAIL_LOGO_URL?.trim()) {
      console.warn('[email] WELCOME_EMAIL_LOGO_URL set but invalid — welcome email will omit banner');
    }
    logQstashStartup();
    await ensureQuizDataSeeded();
    const quizStatus = await getQuizBootstrapStatus();
    console.log('[quiz] Mind Center ready:', {
      questions: quizStatus.questionsCount,
      categories: quizStatus.categoriesCount,
      readyForQuizUi: quizStatus.readyForQuizUi,
      readyForPredict: quizStatus.readyForPredict,
    });

    /**
     * Marketplace readiness, logged loudly because a missing key here means the app
     * shows "Book" buttons that cannot take a payment.
     */
    const stripeSecret = process.env.STRIPE_SECRET_KEY?.trim() || '';
    const stripeMode = stripeSecret.startsWith('sk_live')
      ? 'live'
      : stripeSecret
        ? 'test'
        : 'not configured';
    console.log('[marketplace] payments:', {
      stripe: stripeMode,
      stripeClientReady: Boolean(getStripe()),
      webhookSecret: Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim()),
      connectWebhookSecret: Boolean(process.env.STRIPE_CONNECT_WEBHOOK_SECRET?.trim()),
      commissionPercent: getPlatformCommissionPercent(),
      cancellationWindowHours: describeCancellationPolicy().windowHours,
      adminApi: isAdminApiConfigured(),
    });
    if (!stripeSecret) {
      console.warn(
        '[marketplace] STRIPE_SECRET_KEY missing — POST /bookings will return 503 and no session can be paid for'
      );
    }
    if (!process.env.STRIPE_WEBHOOK_SECRET?.trim()) {
      console.warn(
        '[marketplace] STRIPE_WEBHOOK_SECRET missing — bookings will only confirm via the app calling /bookings/:id/confirm'
      );
    }

    if (!process.env.STRIPE_CONNECT_WEBHOOK_SECRET?.trim()) {
      console.warn(
        '[marketplace] STRIPE_CONNECT_WEBHOOK_SECRET missing — a coach’s payout status only updates when they open their Stripe screen'
      );
    }

    startBookingSweeper();

    // PT mock seed disabled — re-enable when frontend uses live trainer data
    // const trainerSeed = await ensureTrainerDataSeeded();
    // console.log('[trainers] PT Network seed:', {
    //   enabled: trainerSeed.enabled,
    //   trainersSeeded: trainerSeed.trainersSeeded,
    //   publishedTrainerCount: trainerSeed.trainerCount,
    //   groupsSeeded: trainerSeed.groupsSeeded,
    //   groupCount: trainerSeed.groupCount,
    // });

    const foodVisionProvider = getFoodVisionProvider();
    const nutritionProvider = getNutritionProvider();
    console.log('[food-vision] providers:', {
      vision: foodVisionProvider,
      nutrition: nutritionProvider,
      geminiConfigured: isGeminiConfigured(),
      fitveteConfigured: isFitveteConfigured(),
    });
    if (foodVisionProvider === 'http') {
      const ready = await checkFoodVisionReady();
      console.log('[food-vision] python http ready:', { ready });
      if (!ready) {
        console.warn(
          '[food-vision] Python service /ready is not 200 yet (cold start). Food scans may return 503 until the model loads.'
        );
      }
    } else if (foodVisionProvider === 'gemini' && !isGeminiConfigured()) {
      console.warn('[food-vision] FOOD_VISION_PROVIDER=gemini but GEMINI_API_KEY is missing');
    } else if (nutritionProvider === 'fitvete' && !isFitveteConfigured()) {
      console.warn('[food-vision] NUTRITION_PROVIDER=fitvete but FITVETE_API_KEY is missing');
    }

    if (process.env.FORM_COACH_API_URL?.trim()) {
      const formCoachReady = await checkFormCoachReady();
      console.log('[form-coach] service configured:', { ready: formCoachReady });
      if (!formCoachReady) {
        console.warn(
          '[form-coach] Python service /health is not OK yet (Render cold start). Analysis may fail until it wakes.'
        );
      }
      const bodyScanEnabled = process.env.BODY_SCAN_ENABLED !== 'false';
      if (bodyScanEnabled) {
        const bodyScanReady = await checkBodyScanReady();
        console.log('[body-scan] feature enabled:', { ready: bodyScanReady });
      } else {
        console.log('[body-scan] BODY_SCAN_ENABLED=false — body scan disabled');
      }
    } else {
      console.log('[form-coach] FORM_COACH_API_URL not set — form analysis disabled');
    }

    const trainerVideoProvider = getTrainerVideoStorageProvider();
    console.log('[trainer-videos] storage:', {
      provider: trainerVideoProvider,
      ready: isTrainerVideoStorageReady(),
    });
    if (trainerVideoProvider === 'r2' && !isTrainerVideoStorageReady()) {
      console.warn('[trainer-videos] TRAINER_VIDEO_STORAGE=r2 but R2_* env vars are incomplete');
    }

    const server = app.listen(PORT, () => {
      console.log(`Server is running on port ${PORT}`);
      console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.error(
          `[server] Port ${PORT} is already in use. Another Node process is still running.`,
          `Find it: netstat -ano | findstr :${PORT}  then: taskkill /PID <pid> /F`
        );
      } else {
        console.error('[server] listen failed:', err.message);
      }
      process.exit(1);
    });
  } catch (error: any) {
    console.error('Failed to start server:', error.message);
    process.exit(1);
  }
}

startServer();

export default app;

