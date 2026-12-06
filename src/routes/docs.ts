import { Router } from 'express';
import { openApiDocument } from '../openapi/document.js';

/** Pinned so the docs page can't change under us; bump deliberately. */
const SCALAR_VERSION = '1.87.0';

// The docs page loads Scalar from jsDelivr. It is only served outside
// production (local `npm run dev`), so no CSP or self-hosting is needed.
const docsHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Condor API</title>
  </head>
  <body>
    <script id="api-reference" data-url="/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@${SCALAR_VERSION}"></script>
  </body>
</html>
`;

export interface DocsOptions {
  /** Serve the interactive docs page at /docs. Off in production. */
  ui: boolean;
}

/**
 * The OpenAPI 3.1 spec (BE-25), generated from the Zod schemas:
 *   GET /openapi.json  always (the repo is public; so is the spec)
 *   GET /docs          Scalar API reference, non-production only
 */
export function docsRouter({ ui }: DocsOptions) {
  const router = Router();
  router.get('/openapi.json', (_req, res) => {
    res.json(openApiDocument());
  });
  if (ui) {
    router.get('/docs', (_req, res) => {
      res.type('html').send(docsHtml);
    });
  }
  return router;
}
