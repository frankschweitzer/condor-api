import { defineConfig } from 'drizzle-kit';
import { LOCAL_DATABASE_URL } from './src/config/env.js';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/index.ts',
  out: './migrations',
  casing: 'snake_case',
  dbCredentials: { url: process.env.DATABASE_URL ?? LOCAL_DATABASE_URL },
  strict: true,
  verbose: true,
});
