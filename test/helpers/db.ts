import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { LOCAL_DATABASE_URL } from '../../src/config/env.js';
import { createDb, type DbHandle } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';

/** Server to create throwaway databases on. Override with TEST_DATABASE_URL. */
export function testServerUrl(): string {
  return process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? LOCAL_DATABASE_URL;
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: withDatabase(testServerUrl(), 'postgres') });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export interface TestDatabase extends DbHandle {
  name: string;
  url: string;
  /** Close the pool and drop the database. */
  destroy: () => Promise<void>;
}

/**
 * Create a uniquely named, fully migrated database for one test file.
 * Call `destroy()` in afterAll.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `condor_test_${randomBytes(6).toString('hex')}`;
  await admin((c) => c.query(`CREATE DATABASE "${name}"`));
  const url = withDatabase(testServerUrl(), name);
  await runMigrations(url);
  const handle = createDb(url);
  return {
    ...handle,
    name,
    url,
    destroy: async () => {
      // pool.end() resolves once it has asked its idle connections to close,
      // not once they have: DROP ... WITH (FORCE) below can still terminate
      // one mid-close (57P01, admin_shutdown). The pool re-emits that as an
      // 'error' event, an uncaught exception without a listener, so expect it.
      handle.pool.on('error', (err: Error & { code?: string }) => {
        if (err.code !== '57P01') throw err;
      });
      await handle.close();
      await admin((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
    },
  };
}

/** Fail fast with a useful message when Postgres isn't running. */
export async function assertPostgresReachable(): Promise<void> {
  try {
    await admin((c) => c.query('SELECT 1'));
  } catch (err) {
    const { host } = new URL(testServerUrl());
    throw new Error(
      `Tests need Postgres at ${host}. Start it with \`npm run db:up\` ` +
        `(docker compose up -d --wait).\nCause: ${(err as Error).message}`,
      { cause: err },
    );
  }
}
