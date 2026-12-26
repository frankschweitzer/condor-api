import type { ErrorRequestHandler, RequestHandler } from 'express';
import { isCaddieDoubleBooked, isTeeTimesInverted } from '../db/errors.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
  UnprocessableError,
} from '../http/errors.js';

export const notFound: RequestHandler = (req, _res, next) => {
  next(new NotFoundError(`No route for ${req.method} ${req.path}`));
};

/** Errors that aren't AppErrors but still mean the client did something wrong. */
function toAppError(err: unknown): AppError | undefined {
  if (err instanceof AppError) return err;
  // Race-safe double-booking check, enforced by Postgres: a 409, not a 500.
  if (isCaddieDoubleBooked(err)) {
    return new ConflictError('Caddie is not available for that time', {
      code: 'caddie_unavailable',
      cause: err,
    });
  }
  // Postgres checks the merged row, so this covers a PATCH of only one of the
  // two, two PATCHes racing, and onboarding with just one set (BE-28).
  if (isTeeTimesInverted(err)) {
    return new UnprocessableError('The last tee time must not be before the first tee time', {
      code: 'last_tee_before_first_tee',
      cause: err,
    });
  }
  // express.json() (body-parser) errors carry `type`, `status` and `expose`.
  const e = err as { type?: unknown; status?: unknown; expose?: unknown; message?: unknown };
  if (e?.type === 'entity.parse.failed') {
    return new BadRequestError('Request body is not valid JSON', {
      code: 'invalid_json',
      cause: err,
    });
  }
  if (
    e?.expose === true &&
    typeof e.status === 'number' &&
    e.status >= 400 &&
    e.status < 500 &&
    typeof e.message === 'string'
  ) {
    const code = typeof e.type === 'string' ? e.type.replaceAll('.', '_') : 'bad_request';
    return new AppError(e.status, code, e.message, { cause: err });
  }
  return undefined;
}

/**
 * Last middleware. Sends `{ error: { code, message, details? } }`. Unknown
 * errors become a generic 500: the message and stack go to the log (as
 * res.err, which pino-http writes with the request ID), never to the client.
 */
export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  // Too late to send our own body; let Express close the connection.
  if (res.headersSent) {
    next(err);
    return;
  }
  const appError = toAppError(err);
  if (appError) {
    res.status(appError.status).json(appError.toBody());
    return;
  }
  res.err = err instanceof Error ? err : new Error(String(err));
  res.status(500).json({ error: { code: 'internal_error', message: 'Internal server error' } });
};
