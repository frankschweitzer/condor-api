import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

// condor-web's Firebase Hosting rewrite forwards /api/** with the prefix kept.
describe('/api prefix (Firebase Hosting rewrite)', () => {
  const app = createApp();

  it.each(['/api/healthz', '/api/healthz/', '/healthz'])('serves %s', async (path) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });
  });

  it('keeps the query string', async () => {
    const res = await request(app).get('/api/openapi.json?x=1');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.1.0');
  });

  it('maps bare /api to / (404 JSON, with the original path)', async () => {
    const res = await request(app).get('/api');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('does not strip look-alike prefixes', async () => {
    const res = await request(app).get('/apix/healthz');
    expect(res.status).toBe(404);
  });
});
