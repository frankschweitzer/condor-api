// npm run openapi            write openapi/openapi.json from the Zod schemas
// npm run openapi -- --check exit 1 if the committed file is out of date (CI)
//
// The spec is generated from src/openapi (BE-25). Commit the file with any
// change to a route, request schema or response schema.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildOpenApiDocument, serializeOpenApi } from '../openapi/document.js';

export const OPENAPI_FILE = resolve(import.meta.dirname, '../../openapi/openapi.json');

const { values } = parseArgs({ options: { check: { type: 'boolean', default: false } } });
const fresh = serializeOpenApi(buildOpenApiDocument());

if (values.check) {
  const committed = await readFile(OPENAPI_FILE, 'utf8').catch(() => '');
  if (committed !== fresh) {
    console.error(
      'openapi/openapi.json is out of date with the Zod schemas. Run `npm run openapi` and commit it.',
    );
    process.exit(1);
  }
  console.error('openapi/openapi.json is up to date.');
} else {
  await mkdir(dirname(OPENAPI_FILE), { recursive: true });
  await writeFile(OPENAPI_FILE, fresh);
  console.error(`Wrote ${OPENAPI_FILE}`);
}
