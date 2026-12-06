import express from 'express';
import { createLogger, httpLogger, type Logger } from './logger.js';
import { stripApiPrefix } from './middleware/api-prefix.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { affiliationsRouter } from './routes/affiliations.js';
import { availabilityRouter } from './routes/availability.js';
import { bookingExpiryJobsRouter } from './routes/booking-expiry-jobs.js';
import { bookingLifecycleRouter } from './routes/booking-lifecycle.js';
import { bookingsRouter } from './routes/bookings.js';
import { caddiesRouter } from './routes/caddies.js';
import { clubBookingsRouter } from './routes/club-bookings.js';
import { deviceTokensRouter } from './routes/device-tokens.js';
import { docsRouter } from './routes/docs.js';
import type { TaskEnqueuer } from './jobs/task-enqueuer.js';
import type { Notifier } from './notifications/notifier.js';
import { clubsRouter } from './routes/clubs.js';
import { healthRouter } from './routes/health.js';
import { internalRouter, type InternalDeps } from './routes/internal.js';
import { jobsRouter, type JobsDeps } from './routes/jobs.js';
import { meRouter } from './routes/me.js';
import { membershipsRouter } from './routes/memberships.js';
import { reviewsRouter } from './routes/reviews.js';
import { searchRouter } from './routes/search.js';

export interface AppOptions {
  /** Defaults to an info logger on stdout (silent under Vitest). */
  logger?: Logger;
  /**
   * Database and Firebase clients for the authenticated API. Without them only
   * /healthz is served (tests that need no database).
   */
  api?: InternalDeps & {
    /** Booking push notifications (BE-23). Omitted: bookings notify no one. */
    notifier?: Notifier;
    /** Expiry Cloud Tasks for new requests (BE-19). Omitted: none (the sweep still expires). */
    enqueuer?: TaskEnqueuer;
  };
  /**
   * OIDC check for the Cloud Tasks / Cloud Scheduler endpoints at
   * /internal/jobs (INFRA-7). Omitted: those routes aren't served.
   */
  jobs?: JobsDeps;
  /**
   * Serve the Scalar API reference at /docs (BE-25). Default: on unless
   * NODE_ENV=production. GET /openapi.json is always served.
   */
  docsUi?: boolean;
}

export function createApp({ logger, api, jobs, docsUi }: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  // Request ID + access log first, so every later middleware has req.id / req.log.
  app.use(httpLogger(logger ?? createLogger({ level: process.env.VITEST ? 'silent' : 'info' })));
  app.use(express.json());
  // condor-web reaches the API through Firebase Hosting at /api/** (WEB-0).
  app.use(stripApiPrefix);

  app.use(healthRouter);
  app.use(docsRouter({ ui: docsUi ?? process.env.NODE_ENV !== 'production' }));
  // Before /internal: job calls carry a Google OIDC token, not a Firebase one.
  if (jobs && api) app.use('/internal/jobs', bookingExpiryJobsRouter(jobs, api)); // before jobsRouter's 404
  if (jobs) app.use('/internal/jobs', jobsRouter(jobs, api));
  if (api) app.use('/internal', internalRouter(api));
  if (api) app.use(affiliationsRouter(api)); // before /caddies and /clubs: they authenticate router-wide
  if (api) app.use(availabilityRouter(api)); // before /caddies, same reason
  if (api) app.use(bookingsRouter(api)); // before /caddies, same reason (GET /caddies/me/bookings)
  if (api) app.use(reviewsRouter(api)); // before /caddies, same reason (GET /caddies/:id/reviews)
  if (api) app.use(bookingLifecycleRouter(api)); // check-in / complete / no-show (BE-21)
  if (api) app.use('/caddies', caddiesRouter(api));
  if (api) app.use(membershipsRouter(api)); // before /clubs: that router authenticates every path
  if (api) app.use(searchRouter(api)); // before /clubs, same reason
  if (api) app.use(clubBookingsRouter(api)); // before /clubs, same reason
  if (api) app.use('/clubs', clubsRouter(api));
  if (api) app.use(deviceTokensRouter(api));
  if (api) app.use(meRouter(api));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
