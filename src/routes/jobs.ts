import { Router } from 'express';
import { NotFoundError } from '../http/errors.js';
import { authenticateJobCaller, type JobAuthOptions } from '../middleware/job-auth.js';

export type JobsDeps = JobAuthOptions;

/**
 * Endpoints called by Cloud Tasks (queue `booking-jobs`) and Cloud Scheduler,
 * mounted at /internal/jobs. Every route needs a Google OIDC token for the
 * invoker service account (see authenticateJobCaller), never a Firebase token.
 *
 * Cloud Tasks retries on any non-2xx, so handlers must be idempotent and
 * return 2xx once the work is done (or is a no-op).
 */
export function jobsRouter(deps: JobsDeps) {
  const router = Router();
  router.use(authenticateJobCaller(deps));

  /**
   * Periodic sweep (Cloud Scheduler `condor-api-sweep`, every 15 min). For now
   * it only logs; booking expiry and reminders (BE-19 / BE-21) go here.
   */
  router.post('/sweep', (req, res) => {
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
    res.status(204).end();
  });

  // Stop here: an unknown job path must not fall through to the operator
  // routes mounted at /internal.
  router.use((req, _res, next) => {
    next(new NotFoundError(`No job route for ${req.method} ${req.baseUrl}${req.path}`));
  });

  return router;
}
