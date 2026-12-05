import { createApp } from './app.js';
import { createFirebaseAdmin } from './auth/admin.js';
import { createFirebaseVerifier } from './auth/verifier.js';
import { loadEnv, pushSenderKind } from './config/env.js';
import { createDb } from './db/client.js';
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
const app = createApp({
  logger,
  api: {
    db,
    verifier: createFirebaseVerifier(firebase),
    admin: createFirebaseAdmin(firebase),
    notifier,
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
