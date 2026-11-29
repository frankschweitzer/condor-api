import { z } from 'zod';

/** The Postgres started by `docker compose up` (see docker-compose.yml). */
export const LOCAL_DATABASE_URL = 'postgres://condor:condor@localhost:5432/condor';

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    // Cloud Run injects PORT; default to 8080 to match its convention locally.
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  })
  .transform((env, ctx) => {
    if (env.DATABASE_URL) return { ...env, DATABASE_URL: env.DATABASE_URL };
    // Never silently fall back to localhost in production.
    if (env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'DATABASE_URL is required in production',
      });
      return z.NEVER;
    }
    return { ...env, DATABASE_URL: LOCAL_DATABASE_URL };
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Parse and validate environment variables. Throws with a readable message
 * listing every invalid or missing variable, so the process fails fast at boot.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
