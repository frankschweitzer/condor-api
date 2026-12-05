import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pino, type DestinationStream, type Logger, type LevelWithSilent } from 'pino';
import { pinoHttp } from 'pino-http';

export type { Logger };

// Cloud Logging reads `severity` (not pino's numeric `level`), `message` and an
// RFC 3339 `time` from JSON lines on stdout. https://cloud.google.com/logging/docs/structured-logging
const severity: Record<string, string> = {
  trace: 'DEBUG',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  fatal: 'CRITICAL',
};

export function createLogger(
  options: { level?: LevelWithSilent; destination?: DestinationStream } = {},
): Logger {
  return pino(
    {
      level: options.level ?? 'info',
      messageKey: 'message',
      timestamp: pino.stdTimeFunctions.isoTime,
      base: undefined, // no pid/hostname: Cloud Run labels each entry with its instance
      formatters: { level: (label) => ({ severity: severity[label] ?? 'DEFAULT' }) },
    },
    options.destination,
  );
}

/** Header carrying the request ID, accepted from callers and echoed on every response. */
export const REQUEST_ID_HEADER = 'x-request-id';

const safeId = /^[\w.:-]{1,128}$/;

/**
 * The caller's X-Request-Id if it looks safe, else the trace ID Cloud Run's
 * front end puts in X-Cloud-Trace-Context ("TRACE_ID/SPAN_ID;o=1"), else a UUID.
 */
export function requestIdOf(req: IncomingMessage): string {
  const given = req.headers[REQUEST_ID_HEADER];
  if (typeof given === 'string' && safeId.test(given)) return given;
  const trace = req.headers['x-cloud-trace-context'];
  const traceId = typeof trace === 'string' ? trace.split('/')[0] : undefined;
  if (traceId && /^[0-9a-f]{32}$/i.test(traceId)) return traceId;
  return randomUUID();
}

/**
 * Per-request logging: assigns req.id, binds it to req.log as `requestId`, and
 * writes one line per finished request (WARNING for 4xx, ERROR for 5xx, with the
 * error from res.err). Only method/url/status are logged, never headers, so
 * bearer tokens and cookies stay out of the logs.
 */
export function httpLogger(logger: Logger) {
  return pinoHttp({
    logger,
    genReqId: (req: IncomingMessage, res: ServerResponse) => {
      const id = requestIdOf(req);
      res.setHeader(REQUEST_ID_HEADER, id);
      return id;
    },
    quietReqLogger: true,
    customAttributeKeys: { reqId: 'requestId' },
    serializers: {
      req: (req: { method: string; url: string }) => ({ method: req.method, url: req.url }),
      res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
    },
    customLogLevel: (_req, res, err) =>
      err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
    // Cloud Run probes would otherwise log a line every few seconds.
    autoLogging: { ignore: (req) => req.url === '/healthz' },
  });
}
