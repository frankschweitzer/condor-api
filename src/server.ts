import { createApp } from './app.js';
import { createFirebaseAdmin } from './auth/admin.js';
import { createGoogleOidcVerifier } from './auth/google-oidc.js';
import { createFirebaseVerifier } from './auth/verifier.js';
import { loadEnv, pushSenderKind, taskEnqueuerKind } from './config/env.js';
import { createDb } from './db/client.js';
import { createCloudTasksEnqueuer, memoryTaskEnqueuer } from './jobs/task-enqueuer.js';
import { createLogger } from './logger.js';
import { createNotifier } from './notifications/notifier.js';
import { createFirebasePushSender, logPushSender } from './notifications/push.js';

const env = loadEnv();
const logger = createLogger({ level: env.LOG_LEVEL });
const { db, close: closeDb } = createDb(env.DATABASE_URL);
// loadEnv() requires FIREBASE_PROJECT_ID outside NODE_ENV=test.
const firebase = {
  projectId: env.FIREBASE_PROJECT_ID!,
  emulatorHost: env.FIREBASE_AUTH_EMULATOR_HOST,
};
const pushSender =
  pushSenderKind(env) === 'fcm'
    ? createFirebasePushSender(firebase.projectId)
    : logPushSender(logger);
const notifier = createNotifier({ db, sender: pushSender });
// Expiry tasks (BE-19); loadEnv() checks cloud-tasks has JOBS_QUEUE and JOBS_OIDC_AUDIENCE.
const enqueuer =
  taskEnqueuerKind(env) === 'cloud-tasks'
    ? createCloudTasksEnqueuer({ queue: env.JOBS_QUEUE!, baseUrl: env.JOBS_OIDC_AUDIENCE! })
    : memoryTaskEnqueuer(logger);
// Cloud Tasks / Scheduler endpoints (INFRA-7); loadEnv() checks both are set or neither.
const jobs =
  env.JOBS_OIDC_AUDIENCE && env.JOBS_INVOKER_EMAIL
    ? {
        verifier: createGoogleOidcVerifier({ audience: env.JOBS_OIDC_AUDIENCE }),
        invokerEmail: env.JOBS_INVOKER_EMAIL,
      }
    : undefined;
if (!jobs) logger.warn('JOBS_OIDC_AUDIENCE / JOBS_INVOKER_EMAIL unset: /internal/jobs not served');
const app = createApp({
  logger,
  jobs,
  docsUi: env.NODE_ENV !== 'production',
  api: {
    db,
    verifier: createFirebaseVerifier(firebase),
    admin: createFirebaseAdmin(firebase),
    notifier,
    enqueuer,
  },
});

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'condor-api listening');
});

// Cloud Run sends SIGTERM before stopping an instance.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => {
      // Let pushes still in flight finish before the pool closes.
      notifier
        .idle()
        .then(closeDb)
        .finally(() => process.exit(0));
    });
  });
}
