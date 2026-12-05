import { z } from 'zod';
import { createFirebaseAdmin, type AuthAdmin } from '../auth/admin.js';
import { loadEnv, type Env } from '../config/env.js';
import { AppError } from '../http/errors.js';

/** Where an operator script is about to write, for the confirmation line. */
export function describeTarget(env: Env): string {
  return env.FIREBASE_AUTH_EMULATOR_HOST
    ? `Firebase Auth emulator at ${env.FIREBASE_AUTH_EMULATOR_HOST} (project ${env.FIREBASE_PROJECT_ID})`
    : `REAL Firebase project ${env.FIREBASE_PROJECT_ID}`;
}

/**
 * Env + Firebase admin client for an operator script. Writing to a real
 * Firebase project (no emulator) needs `--yes`, so a stray .env can't create
 * real accounts by accident.
 */
export function operatorContext(confirmed: boolean): { env: Env; admin: AuthAdmin } {
  const env = loadEnv();
  const projectId = env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID is required');
  console.error(`Target: ${describeTarget(env)}`);
  if (!env.FIREBASE_AUTH_EMULATOR_HOST && !confirmed) {
    throw new Error('Refusing to change a real Firebase project without --yes');
  }
  return {
    env,
    admin: createFirebaseAdmin({ projectId, emulatorHost: env.FIREBASE_AUTH_EMULATOR_HOST }),
  };
}

/** Run a script's main(); print AppErrors and Zod errors readably and exit 1 on failure. */
export function runCli(main: () => Promise<void>): void {
  main().then(
    () => process.exit(0),
    (err: unknown) => {
      if (err instanceof z.ZodError) {
        console.error(`Invalid arguments:\n${z.prettifyError(err)}`);
      } else if (err instanceof AppError) {
        const details = err.details === undefined ? '' : ` ${JSON.stringify(err.details)}`;
        console.error(`Error (${err.code}): ${err.message}${details}`);
      } else {
        console.error(err instanceof Error ? err.message : err);
      }
      process.exit(1);
    },
  );
}
