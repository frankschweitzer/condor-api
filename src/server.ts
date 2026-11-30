import { createApp } from './app.js';
import { loadEnv } from './config/env.js';
import { createLogger } from './logger.js';

const env = loadEnv();
const logger = createLogger({ level: env.LOG_LEVEL });
const app = createApp({ logger });

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'condor-api listening');
});

// Cloud Run sends SIGTERM before stopping an instance.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
