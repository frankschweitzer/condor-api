import { z } from 'zod';

/** The Postgres started by `docker compose up` (see docker-compose.yml). */
export const LOCAL_DATABASE_URL = 'postgres://condor:condor@localhost:5432/condor';

const baseSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Cloud Run injects PORT; default to 8080 to match its convention locally.
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  // Firebase project whose ID tokens we accept (the token's `aud`). Locally
  // `demo-condor` with the Auth emulator; see README "Auth (Firebase)".
  FIREBASE_PROJECT_ID: z
    .string()
    .regex(/^[a-z][a-z0-9-]{4,29}$/, 'must be a Firebase/GCP project ID')
    .optional(),
  // host:port of the Firebase Auth emulator. When set, firebase-admin accepts
  // the emulator's unsigned tokens, so it is refused in production.
  FIREBASE_AUTH_EMULATOR_HOST: z
    .string()
    .regex(/^[\w.-]+:\d{1,5}$/, 'must be host:port, e.g. 127.0.0.1:9099')
    .optional(),
  // How booking pushes go out (BE-23): `fcm` sends through Firebase Cloud
  // Messaging, `log` only logs them. Default: `log` for demo-* (emulator)
  // projects, which have no FCM, else `fcm`. See pushSenderKind().
  PUSH_SENDER: z.enum(['fcm', 'log']).optional(),
  // Cloud Tasks / Cloud Scheduler job endpoints (INFRA-7, /internal/jobs).
  // Set both to serve them: calls must carry a Google OIDC token with this
  // audience (the service's run.app URL), minted for this service account.
  JOBS_OIDC_AUDIENCE: z.url({ protocol: /^https?$/ }).optional(),
  JOBS_INVOKER_EMAIL: z.email().optional(),
  // Full queue name for enqueueing tasks (BE-19 / BE-21), e.g.
  // projects/<p>/locations/us-central1/queues/booking-jobs.
  JOBS_QUEUE: z
    .string()
    .regex(/^projects\/[^/]+\/locations\/[^/]+\/queues\/[^/]+$/, 'must be a full queue name')
    .optional(),
  // How booking jobs are enqueued (BE-19): `cloud-tasks` creates real tasks
  // on JOBS_QUEUE, `memory` only records and logs them (the sweep still
  // expires bookings). Default: `cloud-tasks` when JOBS_QUEUE is set, else
  // `memory`. See taskEnqueuerKind().
  JOBS_ENQUEUER: z.enum(['cloud-tasks', 'memory']).optional(),
});

interface LoadEnvOptions {
  /**
   * Require FIREBASE_PROJECT_ID outside NODE_ENV=test (default true). Tools
   * that never verify tokens, such as `npm run db:migrate`, pass false.
   */
  requireFirebase?: boolean;
}

const envSchema = ({ requireFirebase = true }: LoadEnvOptions = {}) =>
  baseSchema.transform((env, ctx) => {
    let failed = false;
    const issue = (path: string, message: string) => {
      failed = true;
      ctx.addIssue({ code: 'custom', path: [path], message });
    };

    // Tests inject a fake token verifier, so they need no Firebase project.
    if (requireFirebase && !env.FIREBASE_PROJECT_ID && env.NODE_ENV !== 'test') {
      issue('FIREBASE_PROJECT_ID', 'FIREBASE_PROJECT_ID is required (use demo-condor locally)');
    }
    if (env.FIREBASE_AUTH_EMULATOR_HOST && env.NODE_ENV === 'production') {
      issue(
        'FIREBASE_AUTH_EMULATOR_HOST',
        'FIREBASE_AUTH_EMULATOR_HOST must not be set in production',
      );
    }
    // Never silently fall back to localhost in production.
    if (!env.DATABASE_URL && env.NODE_ENV === 'production') {
      issue('DATABASE_URL', 'DATABASE_URL is required in production');
    }
    if (!env.JOBS_OIDC_AUDIENCE !== !env.JOBS_INVOKER_EMAIL) {
      issue(
        'JOBS_OIDC_AUDIENCE',
        'set JOBS_OIDC_AUDIENCE and JOBS_INVOKER_EMAIL together, or neither',
      );
    }
    if (taskEnqueuerKind(env) === 'cloud-tasks' && !(env.JOBS_QUEUE && env.JOBS_OIDC_AUDIENCE)) {
      issue('JOBS_ENQUEUER', 'JOBS_ENQUEUER=cloud-tasks needs JOBS_QUEUE and JOBS_OIDC_AUDIENCE');
    }
    if (failed) return z.NEVER;
    return { ...env, DATABASE_URL: env.DATABASE_URL ?? LOCAL_DATABASE_URL };
  });

export type Env = z.infer<ReturnType<typeof envSchema>>;

/**
 * Parse and validate environment variables. Throws with a readable message
 * listing every invalid or missing variable, so the process fails fast at boot.
 */
export function loadEnv(
  source: NodeJS.ProcessEnv = process.env,
  options: LoadEnvOptions = {},
): Env {
  const result = envSchema(options).safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/** The push sender to use: PUSH_SENDER if set, else `log` for demo-* projects and `fcm` otherwise. */
export function pushSenderKind(
  env: Pick<Env, 'PUSH_SENDER' | 'FIREBASE_PROJECT_ID'>,
): 'fcm' | 'log' {
  if (env.PUSH_SENDER) return env.PUSH_SENDER;
  return !env.FIREBASE_PROJECT_ID || env.FIREBASE_PROJECT_ID.startsWith('demo-') ? 'log' : 'fcm';
}

/** The task enqueuer to use: JOBS_ENQUEUER if set, else `cloud-tasks` when JOBS_QUEUE is set, else `memory`. */
export function taskEnqueuerKind(
  env: Pick<Env, 'JOBS_ENQUEUER' | 'JOBS_QUEUE'>,
): 'cloud-tasks' | 'memory' {
  return env.JOBS_ENQUEUER ?? (env.JOBS_QUEUE ? 'cloud-tasks' : 'memory');
}
