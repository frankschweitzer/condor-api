import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // DB tests run against a real Postgres (docker compose); check it's up first.
    globalSetup: ['test/global-setup.ts'],
  },
});
