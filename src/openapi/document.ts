import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { registerPaths } from './paths.js';

type Document = ReturnType<OpenApiGeneratorV31['generateDocument']>;

const description = `Condor caddie-booking API.

Every route except \`/healthz\` needs \`Authorization: Bearer <token>\`: a Firebase Auth
ID token for user routes, or a Google OIDC token for \`/internal/jobs/*\` (Cloud Tasks
and Cloud Scheduler only). Routes tagged **Internal** (and marked \`x-internal\`) are
for Condor operators and Google Cloud, not for the web or mobile apps.

Errors are always \`{ "error": { "code", "message", "details"? } }\`. Branch on \`code\`.
Timestamps are ISO 8601 strings.`;

/**
 * zod-to-openapi marks a schema nullable when it accepts `null`, and
 * z.coerce.number() accepts it (Number(null) is 0), so `?offset=` came out as
 * `integer | null`. A query string can't carry null; drop it from query params.
 */
function dropNullFromQueryParams(doc: Document) {
  for (const item of Object.values(doc.paths ?? {})) {
    for (const op of Object.values(item)) {
      const params = (op as { parameters?: unknown[] } | undefined)?.parameters;
      for (const param of params ?? []) {
        const p = param as { in?: string; schema?: { type?: unknown } };
        if (p.in === 'query' && Array.isArray(p.schema?.type)) {
          const types = p.schema.type.filter((t) => t !== 'null');
          p.schema.type = types.length === 1 ? types[0] : types;
        }
      }
    }
  }
}

/** Build the OpenAPI 3.1 document from the Zod schemas. Deterministic. */
export function buildOpenApiDocument(): Document {
  const registry = new OpenAPIRegistry();
  registerPaths(registry);
  const doc = new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: { title: 'Condor API', version: '1.0.0', description },
    tags: [
      { name: 'Health' },
      { name: 'Me' },
      { name: 'Device tokens' },
      { name: 'Golfers' },
      { name: 'Caddies' },
      { name: 'Clubs' },
      { name: 'Memberships' },
      { name: 'Affiliations' },
      { name: 'Availability' },
      { name: 'Search' },
      { name: 'Bookings' },
      { name: 'Reviews' },
      {
        name: 'Internal',
        description: 'Operators and Google Cloud only; not for the web or mobile apps.',
        'x-internal': true,
      } as { name: string },
    ],
  });
  dropNullFromQueryParams(doc);
  return doc;
}

let cached: Document | undefined;

/** The document, built once per process (it never changes at runtime). */
export function openApiDocument(): Document {
  cached ??= buildOpenApiDocument();
  return cached;
}

/** The committed file's exact contents: 2-space JSON plus a trailing newline. */
export const serializeOpenApi = (doc: Document) => `${JSON.stringify(doc, null, 2)}\n`;
