import express, { Router } from 'express';
import request from 'supertest';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../src/http/errors.js';
import { createLogger, httpLogger } from '../src/logger.js';
import { errorHandler, notFound } from '../src/middleware/errors.js';
import { validate } from '../src/middleware/validate.js';

function logSink() {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (line: string) => void lines.push(JSON.parse(line)) },
  });
  return { lines, logger };
}

/** Test app with the same middleware order as createApp, around `routes`. */
function appWith(routes: Router) {
  const { lines, logger } = logSink();
  const app = express();
  app.use(httpLogger(logger));
  app.use(express.json());
  app.use(routes);
  app.use(notFound);
  app.use(errorHandler);
  return { app, lines };
}

/** pino-http writes the access line on 'finish', which can land just after the response. */
async function logLine(
  lines: Record<string, unknown>[],
  match: (l: Record<string, unknown>) => boolean,
) {
  for (let i = 0; i < 50; i++) {
    const found = lines.find(match);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no matching log line in ${JSON.stringify(lines)}`);
}

const createThing = z.object({
  name: z.string().trim().min(1),
  players: z.number().int().min(1).max(4),
  address: z.object({ zipcode: z.string().regex(/^\d{5}$/) }).optional(),
});

describe('validate()', () => {
  const router = Router();
  router.post(
    '/clubs/:clubId/things',
    validate({
      params: z.object({ clubId: z.uuid() }),
      query: z.object({ dryRun: z.stringbool().default(false) }),
      body: createThing,
    }),
    (req, res) => {
      expectTypeOf(req.body).toEqualTypeOf<z.output<typeof createThing>>();
      expectTypeOf(req.query.dryRun).toEqualTypeOf<boolean>();
      expectTypeOf(req.params.clubId).toEqualTypeOf<string>();
      res.status(201).json({ body: req.body, query: req.query, params: req.params });
    },
  );
  const { app } = appWith(router);
  const clubId = '3f1e7a52-8a7b-4c33-9a43-5d6b1c2e9f10';

  it('passes parsed, coerced and stripped values to the handler', async () => {
    const res = await request(app)
      .post(`/clubs/${clubId}/things?dryRun=true`)
      .send({ name: '  Pine  ', players: 2, extra: 'dropped' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      body: { name: 'Pine', players: 2 },
      query: { dryRun: true },
      params: { clubId },
    });
  });

  it('applies query defaults', async () => {
    const res = await request(app)
      .post(`/clubs/${clubId}/things`)
      .send({ name: 'Pine', players: 1 });
    expect(res.body.query).toEqual({ dryRun: false });
  });

  it('returns 400 with field-level details from every source', async () => {
    const res = await request(app)
      .post('/clubs/not-a-uuid/things?dryRun=maybe')
      .send({ name: '', players: 5, address: { zipcode: 'abc' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'validation_failed',
      message: 'Request validation failed',
    });
    const fields = res.body.error.details.map(
      (d: { source: string; field: string }) => `${d.source}:${d.field}`,
    );
    expect(fields).toEqual([
      'params:clubId',
      'query:dryRun',
      'body:name',
      'body:players',
      'body:address.zipcode',
    ]);
    expect(res.body.error.details[3]).toMatchObject({
      source: 'body',
      field: 'players',
      code: 'too_big',
      message: expect.any(String),
    });
  });

  it('reports a missing or non-object body as one root issue', async () => {
    const res = await request(app).post(`/clubs/${clubId}/things`);
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([
      expect.objectContaining({ source: 'body', field: '', code: 'invalid_type' }),
    ]);
  });
});

describe('errorHandler', () => {
  const router = Router();
  router.get('/throw/:kind', (req) => {
    switch (req.params.kind) {
      case 'bad':
        throw new BadRequestError('Tee time is in the past', { code: 'tee_time_past' });
      case 'unauthorized':
        throw new UnauthorizedError();
      case 'forbidden':
        throw new ForbiddenError('Clubs only');
      case 'missing':
        throw new NotFoundError('Booking not found');
      case 'conflict':
        throw new ConflictError('Already reviewed', { details: { bookingId: 'b1' } });
      case 'teapot':
        throw new AppError(418, 'teapot', 'Short and stout');
      default:
        throw new Error('db password is hunter2');
    }
  });
  router.get('/async-boom', async () => {
    await Promise.resolve();
    throw new TypeError('cannot read properties of undefined');
  });
  router.post('/echo', (req, res) => {
    res.json(req.body);
  });
  const { app, lines } = appWith(router);

  it.each([
    ['bad', 400, { code: 'tee_time_past', message: 'Tee time is in the past' }],
    ['unauthorized', 401, { code: 'unauthorized', message: 'Authentication required' }],
    ['forbidden', 403, { code: 'forbidden', message: 'Clubs only' }],
    ['missing', 404, { code: 'not_found', message: 'Booking not found' }],
    [
      'conflict',
      409,
      { code: 'conflict', message: 'Already reviewed', details: { bookingId: 'b1' } },
    ],
    ['teapot', 418, { code: 'teapot', message: 'Short and stout' }],
  ])('maps %s to %i', async (kind, status, error) => {
    const res = await request(app).get(`/throw/${kind}`);
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ error });
  });

  it('returns a generic 500 without the message or stack', async () => {
    const res = await request(app).get('/throw/unknown');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
    expect(res.text).not.toContain('hunter2');
    expect(res.text).not.toContain('at ');
  });

  it('logs unhandled errors with the request ID, stack included', async () => {
    const res = await request(app).get('/async-boom').set('X-Request-Id', 'req-boom-1');
    expect(res.status).toBe(500);
    expect(res.headers['x-request-id']).toBe('req-boom-1');
    const line = await logLine(lines, (l) => l.requestId === 'req-boom-1');
    expect(line).toMatchObject({
      severity: 'ERROR',
      requestId: 'req-boom-1',
      req: { method: 'GET', url: '/async-boom' },
      res: { statusCode: 500 },
      err: { type: 'TypeError', message: 'cannot read properties of undefined' },
    });
    expect((line.err as { stack: string }).stack).toContain('TypeError');
  });

  it('returns 400 invalid_json for a malformed JSON body', async () => {
    const res = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{"players": ');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: { code: 'invalid_json', message: 'Request body is not valid JSON' },
    });
  });

  it('returns 413 for an oversized body', async () => {
    const res = await request(app)
      .post('/echo')
      .send({ notes: 'x'.repeat(200_000) });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('entity_too_large');
  });

  it('returns 404 in the standard shape for unknown routes', async () => {
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'not_found', message: 'No route for GET /nope' } });
  });

  it('ValidationError is a 400 BadRequestError', () => {
    const err = new ValidationError([{ source: 'body', field: 'x', message: 'm', code: 'c' }]);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err).toMatchObject({ status: 400, code: 'validation_failed', name: 'ValidationError' });
  });
});

describe('createApp logging', () => {
  it('assigns a request ID, echoes it, and writes a Cloud Logging access line', async () => {
    const { lines, logger } = logSink();
    const res = await request(createApp({ logger })).get('/nope');
    const id = res.headers['x-request-id'];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const line = await logLine(lines, (l) => l.requestId === id);
    expect(line).toMatchObject({
      severity: 'WARNING', // 4xx
      message: 'request completed',
      req: { method: 'GET', url: '/nope' },
      res: { statusCode: 404 },
    });
    expect(Date.parse(line.time as string)).not.toBeNaN();
    expect(line).not.toHaveProperty('level');
    expect(line).not.toHaveProperty('pid');
  });

  it('never logs request headers', async () => {
    const { lines, logger } = logSink();
    const res = await request(createApp({ logger }))
      .get('/nope')
      .set('Authorization', 'Bearer secret-token')
      .set('Cookie', 'session=secret-cookie');
    await logLine(lines, (l) => l.requestId === res.headers['x-request-id']);
    expect(JSON.stringify(lines)).not.toContain('secret');
  });

  it('uses the Cloud Run trace ID when no X-Request-Id is sent, and ignores unsafe IDs', async () => {
    const { logger } = logSink();
    const app = createApp({ logger });
    const traceId = '105445aa7843bc8bf206b12000100000';
    const traced = await request(app).get('/nope').set('X-Cloud-Trace-Context', `${traceId}/1;o=1`);
    expect(traced.headers['x-request-id']).toBe(traceId);
    for (const unsafe of ['has spaces', '<script>', 'x'.repeat(129)]) {
      const res = await request(app).get('/nope').set('X-Request-Id', unsafe);
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('does not log health checks', async () => {
    const { lines, logger } = logSink();
    await request(createApp({ logger })).get('/healthz');
    await new Promise((r) => setTimeout(r, 50));
    expect(lines).toEqual([]);
  });
});
