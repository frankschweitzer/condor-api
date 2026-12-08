import { readFile } from 'node:fs/promises';
import { OpenAPIRegistry, type RouteConfig } from '@asteasolutions/zod-to-openapi';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { createApp } from '../src/app.js';
import type { GoogleOidcVerifier } from '../src/auth/google-oidc.js';
import type { Db } from '../src/db/client.js';
import { buildOpenApiDocument, serializeOpenApi } from '../src/openapi/document.js';
import { registerPaths, toOpenApiPath } from '../src/openapi/paths.js';
import { fakeAuthAdmin, fakeVerifier } from './helpers/auth.js';

// Remember the schemas each validate() middleware was built with, so the walk
// below can match a mounted route to the exact schema objects it validates.
type Schemas = { params?: z.ZodType; query?: z.ZodType; body?: z.ZodType };
const validated = vi.hoisted(() => new WeakMap<object, Schemas>());
vi.mock('../src/middleware/validate.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/middleware/validate.js')>();
  return {
    ...mod,
    validate: (schemas: Schemas) => {
      const handler = mod.validate(schemas);
      validated.set(handler, schemas);
      return handler;
    },
  };
});

// Express 5 layers keep no mount path, so record it when router.use() adds one.
interface Layer {
  handle: RequestHandler & { stack?: Layer[] };
  route?: { path: string; methods: Record<string, boolean>; stack: Layer[] };
  mountPath?: string;
}
type RouterProto = { use: (...args: unknown[]) => unknown; stack: Layer[] };
const proto = express.Router as unknown as { prototype: RouterProto };
const originalUse = proto.prototype.use;
proto.prototype.use = function (this: RouterProto, ...args: unknown[]) {
  const before = this.stack.length;
  const result = originalUse.apply(this, args);
  const mountPath = typeof args[0] === 'string' ? args[0] : '/';
  for (const layer of this.stack.slice(before)) layer.mountPath = mountPath;
  return result;
};

/** Routes that serve the spec itself; not part of it. */
const SPEC_ROUTES = new Set(['GET /openapi.json', 'GET /docs']);

interface MountedRoute {
  key: string; // e.g. "POST /bookings/{id}/accept"
  schemas: Schemas;
}

function walk(stack: Layer[], prefix: string, out: MountedRoute[]) {
  for (const layer of stack) {
    if (layer.route) {
      const schemas: Schemas = {};
      for (const l of layer.route.stack) Object.assign(schemas, validated.get(l.handle));
      for (const method of Object.keys(layer.route.methods)) {
        // A router's '/' under a mount (e.g. GET /clubs) serves the mount path itself.
        const full = layer.route.path === '/' && prefix ? prefix : prefix + layer.route.path;
        const path = toOpenApiPath(full);
        out.push({ key: `${method.toUpperCase()} ${path}`, schemas });
      }
    } else if (layer.handle.stack) {
      const mount = layer.mountPath && layer.mountPath !== '/' ? layer.mountPath : '';
      walk(layer.handle.stack, prefix + mount, out);
    }
  }
  return out;
}

/** Every route the full app (API + job endpoints) mounts. */
function mountedRoutes(): MountedRoute[] {
  const app = createApp({
    api: { db: {} as Db, verifier: fakeVerifier({}), admin: fakeAuthAdmin().admin },
    jobs: { verifier: {} as GoogleOidcVerifier, invokerEmail: 'invoker@example.com' },
    docsUi: true,
  });
  const router = (app as unknown as { router: { stack: Layer[] } }).router;
  return walk(router.stack, '', []).filter((r) => !SPEC_ROUTES.has(r.key));
}

function specRoutes(): Map<string, RouteConfig> {
  const registry = new OpenAPIRegistry();
  registerPaths(registry);
  const routes = new Map<string, RouteConfig>();
  for (const def of registry.definitions) {
    if (def.type === 'route')
      routes.set(`${def.route.method.toUpperCase()} ${def.route.path}`, def.route);
  }
  return routes;
}

const bodySchema = (route: RouteConfig) =>
  (route.request?.body?.content['application/json'] as { schema?: z.ZodType } | undefined)?.schema;

describe('OpenAPI spec (BE-25)', () => {
  const mounted = mountedRoutes();
  const spec = specRoutes();
  const doc = buildOpenApiDocument();

  it('lists exactly the routes createApp() mounts', () => {
    const app = mounted.map((r) => r.key).sort();
    const documented = [...spec.keys()].sort();
    expect(new Set(app).size).toBe(app.length); // no route mounted twice
    expect(app.length).toBeGreaterThanOrEqual(47);
    expect(documented).toEqual(app);
  });

  it('describes each request with the very schemas validate() uses', () => {
    for (const { key, schemas } of mounted) {
      const route = spec.get(key)!;
      expect(route.request?.params === schemas.params, `${key} params`).toBe(true);
      expect(route.request?.query === schemas.query, `${key} query`).toBe(true);
      expect(bodySchema(route) === schemas.body, `${key} body`).toBe(true);
    }
  });

  it('gives every operation a 2xx response, auth and its path parameters', () => {
    for (const [path, item] of Object.entries(doc.paths ?? {})) {
      for (const [method, op] of Object.entries(item) as [string, Record<string, unknown>][]) {
        const key = `${method.toUpperCase()} ${path}`;
        const responses = op.responses as Record<string, { content?: unknown }>;
        const ok = Object.keys(responses).filter((s) => s.startsWith('2'));
        expect(ok.length, key).toBeGreaterThan(0);
        for (const status of ok) {
          if (status !== '204')
            expect(responses[status]!.content, `${key} ${status}`).toBeDefined();
        }
        const security = op.security as Record<string, string[]>[];
        if (path === '/healthz') expect(security).toEqual([]);
        else if (path.startsWith('/internal/jobs/')) expect(security).toEqual([{ googleOidc: [] }]);
        else expect(security, key).toEqual([{ firebase: [] }]);
        if (path.startsWith('/internal/')) {
          expect(op.tags).toEqual(['Internal']);
          expect(op['x-internal']).toBe(true);
        }
        if (security.length > 0) expect(responses['401'], key).toBeDefined();
        const pathParams = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        const declared = ((op.parameters ?? []) as { in: string; name: string }[])
          .filter((p) => p.in === 'path')
          .map((p) => p.name)
          .sort();
        expect(declared, key).toEqual(pathParams);
      }
    }
  });

  it('uses the shared error envelope for every 4xx/5xx', () => {
    for (const item of Object.values(doc.paths ?? {})) {
      for (const op of Object.values(item) as { responses: Record<string, unknown> }[]) {
        for (const [status, res] of Object.entries(op.responses)) {
          if (Number(status) >= 400) {
            expect(res).toMatchObject({
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
            });
          }
        }
      }
    }
  });

  it('declares the Firebase bearer and Google OIDC security schemes', () => {
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.components?.securitySchemes).toMatchObject({
      firebase: { type: 'http', scheme: 'bearer' },
      googleOidc: { type: 'openIdConnect' },
    });
  });

  it('matches the committed openapi/openapi.json (run `npm run openapi`)', async () => {
    const committed = await readFile(new URL('../openapi/openapi.json', import.meta.url), 'utf8');
    expect(committed === serializeOpenApi(doc)).toBe(true);
  });
});

describe('GET /openapi.json and /docs', () => {
  it('serves the spec, even without the API mounted', async () => {
    const res = await request(createApp({ docsUi: false })).get('/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(JSON.parse(serializeOpenApi(buildOpenApiDocument())));
  });

  it('serves the docs page only when enabled', async () => {
    const on = await request(createApp({ docsUi: true })).get('/docs');
    expect(on.status).toBe(200);
    expect(on.type).toBe('text/html');
    expect(on.text).toContain('data-url="/openapi.json"');

    const off = await request(createApp({ docsUi: false })).get('/docs');
    expect(off.status).toBe(404);
  });
});
