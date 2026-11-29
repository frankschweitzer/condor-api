import { assertPostgresReachable } from './helpers/db.js';

// Runs once before the suite: check Postgres is up so DB tests fail with one
// clear message instead of a wall of connection errors.
export default async function setup() {
  await assertPostgresReachable();
}
