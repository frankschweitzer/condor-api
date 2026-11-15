import { Router } from 'express';
import { getHealth } from '../services/health.js';

export const healthRouter = Router();

healthRouter.get('/healthz', (_req, res) => {
  res.status(200).json(getHealth());
});
