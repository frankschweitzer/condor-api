import type { Request, RequestHandler } from 'express';
import type { z } from 'zod';
import { ValidationError, type FieldIssue } from '../http/errors.js';

type Source = FieldIssue['source'];
type Schemas = Partial<Record<Source, z.ZodType>>;
type Out<S extends Schemas, K extends Source, Default> = S[K] extends z.ZodType
  ? z.output<S[K]>
  : Default;

/**
 * Parse req.body / req.query / req.params with Zod and replace them with the
 * parsed (coerced, defaulted, stripped) values. Every issue from every source
 * is collected into one 400 ValidationError.
 *
 * The handler after it is typed from the schemas:
 *
 *   router.post('/bookings', validate({ body: createBooking }), (req, res) => {
 *     req.body.teeTime; // Date
 *   });
 *
 * Query strings arrive as strings, so query schemas should use z.coerce for numbers/dates.
 */
export function validate<S extends Schemas>(
  schemas: S,
): RequestHandler<
  Out<S, 'params', Request['params']>,
  unknown,
  Out<S, 'body', unknown>,
  Out<S, 'query', Request['query']>
> {
  const sources = (['params', 'query', 'body'] as const).filter((s) => schemas[s]);
  return async (req, _res, next) => {
    const issues: FieldIssue[] = [];
    const parsed: Partial<Record<Source, unknown>> = {};
    for (const source of sources) {
      const result = await schemas[source]!.safeParseAsync(req[source]);
      if (result.success) {
        parsed[source] = result.data;
      } else {
        for (const issue of result.error.issues) {
          issues.push({
            source,
            field: issue.path.map(String).join('.'),
            message: issue.message,
            code: issue.code,
          });
        }
      }
    }
    if (issues.length > 0) throw new ValidationError(issues);

    if ('params' in parsed) req.params = parsed.params as typeof req.params;
    if ('body' in parsed) req.body = parsed.body as typeof req.body;
    // Express 5 defines req.query as a getter; shadow it with the parsed value.
    if ('query' in parsed) {
      Object.defineProperty(req, 'query', {
        value: parsed.query,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    next();
  };
}
