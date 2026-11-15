import { createApp } from './app.js';
import { loadEnv } from './config/env.js';

const env = loadEnv();
const app = createApp();

const server = app.listen(env.PORT, () => {
  console.log(`condor-api listening on :${env.PORT} (${env.NODE_ENV})`);
});

// Cloud Run sends SIGTERM before stopping an instance.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
