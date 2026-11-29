import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema/index.js';

export type Db = NodePgDatabase<typeof schema>;

export interface DbHandle {
  db: Db;
  pool: pg.Pool;
  /** Close every pooled connection. Call on shutdown. */
  close: () => Promise<void>;
}

/**
 * Create a Drizzle client backed by a node-postgres pool. Connections open
 * lazily, so this does not touch the network until the first query.
 */
export function createDb(databaseUrl: string): DbHandle {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  // TS property names map to snake_case columns (createdAt -> created_at).
  const db = drizzle({ client: pool, schema, casing: 'snake_case' });
  return { db, pool, close: () => pool.end() };
}
