import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { loadEnv } from '../config/env.js';
import { createDb } from './client.js';

// Repo-root migrations/ — same relative path from src/db and dist/db.
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../migrations', import.meta.url));

/** Apply every pending migration in migrations/ (generated and hand-written). */
export async function runMigrations(databaseUrl: string): Promise<void> {
  const { db, close } = createDb(databaseUrl);
  try {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await close();
  }
}

// CLI: `npm run db:migrate`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { DATABASE_URL } = loadEnv(process.env, { requireFirebase: false });
  const { host, pathname } = new URL(DATABASE_URL);
  console.log(`Migrating ${host}${pathname} ...`);
  runMigrations(DATABASE_URL)
    .then(() => console.log('Migrations applied.'))
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
