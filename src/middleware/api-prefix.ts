import type { RequestHandler } from 'express';

/**
 * Serves every route under /api as well as at the root (WEB-0).
 *
 * condor-web's Firebase Hosting rewrites /api/** to this Cloud Run service so
 * the browser calls the API on its own origin (no CORS). Hosting forwards the
 * path unchanged, so /api/clubs/me arrives as /api/clubs/me. This strips the
 * prefix before routing; req.originalUrl keeps it for logs. Direct calls
 * (mobile, Cloud Tasks, *.run.app) keep using unprefixed paths.
 */
export const stripApiPrefix: RequestHandler = (req, _res, next) => {
  const { url } = req;
  if (url === '/api' || url.startsWith('/api/') || url.startsWith('/api?')) {
    const rest = url.slice('/api'.length);
    req.url = rest.startsWith('/') ? rest : `/${rest}`;
  }
  next();
};
