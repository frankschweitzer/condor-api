import type { ErrorRequestHandler, RequestHandler } from 'express';
import { isCaddieDoubleBooked } from '../db/errors.js';

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'not_found' });
};

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  // Race-safe double-booking check, enforced by Postgres: a 409, not a 500.
  if (isCaddieDoubleBooked(err)) {
    res.status(409).json({ error: 'caddie_unavailable' });
    return;
  }
  console.error(err);
  res.status(500).json({ error: 'internal_error' });
};
