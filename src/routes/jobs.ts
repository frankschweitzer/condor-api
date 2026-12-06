import { Router } from 'express';
import type { Db } from '../db/client.js';
import { NotFoundError } from '../http/errors.js';
import { autoCompleteBookings } from '../jobs/sweep/auto-complete.js';
import { expireRequests } from '../jobs/sweep/expire-requests.js';
import type { Logger } from '../logger.js';
import { authenticateJobCaller, type JobAuthOptions } from '../middleware/job-auth.js';
import type { Notifier } from '../notifications/notifier.js';

export type JobsDeps = JobAuthOptions;

/** What the sweep's steps need. Without it the sweep only logs (tests of the auth). */
export interface SweepDeps {
  db: Db;
  notifier?: Notifier;
}

/** What each sweep step gets. */
export interface SweepContext {
  db: Db;
  log: Logger;
  notifier?: Notifier;
  now: Date;
}

/**
 * The sweep's steps, run in order on every sweep, each on its own: one
 * failing doesn't skip the others. Add a step with one line here.
 */
const sweepSteps: Record<string, (ctx: SweepContext) => Promise<unknown>> = {
  'expire-requests': expireRequests, // BE-19: decline expired requests a task missed
  'auto-complete': ({ db, log, now }) => autoCompleteBookings(db, log, now), // BE-21
};

/**
 * Endpoints called by Cloud Tasks (queue `booking-jobs`) and Cloud Scheduler,
 * mounted at /internal/jobs. Every route needs a Google OIDC token for the
 * invoker service account (see authenticateJobCaller), never a Firebase token.
 *
 * Cloud Tasks retries on any non-2xx, so handlers must be idempotent and
 * return 2xx once the work is done (or is a no-op).
 */
export function jobsRouter(deps: JobsDeps, sweep?: SweepDeps) {
  const router = Router();
  router.use(authenticateJobCaller(deps));

  /**
   * Periodic sweep (Cloud Scheduler `condor-api-sweep`, every 15 min): runs
   * every step in sweepSteps. 204 when all succeed; 500 if any threw (every
   * step is idempotent, so a retry is safe).
   */
  router.post('/sweep', async (req, res) => {
    req.log.info(
      {
        job: 'sweep',
        schedulerJob: req.get('x-cloudscheduler-jobname'),
        queue: req.get('x-cloudtasks-queuename'),
        task: req.get('x-cloudtasks-taskname'),
        attempt: req.get('x-cloudtasks-taskretrycount'),
      },
      'job sweep: authenticated call',
    );
    let failed = 0;
    if (sweep) {
      const { db, notifier } = sweep;
      const ctx: SweepContext = { db, notifier, log: req.log, now: new Date() };
      for (const [step, run] of Object.entries(sweepSteps)) {
        try {
          await run(ctx);
        } catch (err) {
          failed++;
          req.log.error({ err, step }, 'job sweep: step failed');
        }
      }
    }
    res.status(failed ? 500 : 204).end();
  });

  // Stop here: an unknown job path must not fall through to the operator
  // routes mounted at /internal.
  router.use((req, _res, next) => {
    next(new NotFoundError(`No job route for ${req.method} ${req.baseUrl}${req.path}`));
  });

  return router;
}
