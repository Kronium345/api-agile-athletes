// Must be imported before any other module — Sentry patches http/express/mongodb
// at import time, so this file loads dotenv itself and has to run first.
import 'dotenv/config';
import * as Sentry from '@sentry/node';
Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',
    // To disable sending user data and HTTP bodies, see:
    // https://docs.sentry.io/platforms/javascript/guides/node/configuration/options/#dataCollection
});
