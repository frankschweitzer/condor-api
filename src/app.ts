import express from 'express';
import { createLogger, httpLogger, type Logger } from './logger.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { healthRouter } from './routes/health.js';

export interface AppOptions {
  /** Defaults to an info logger on stdout (silent under Vitest). */
  logger?: Logger;
}

export function createApp({ logger }: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  // Request ID + access log first, so every later middleware has req.id / req.log.
  app.use(httpLogger(logger ?? createLogger({ level: process.env.VITEST ? 'silent' : 'info' })));
  app.use(express.json());

  app.use(healthRouter);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
