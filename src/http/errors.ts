/** Body of every error response: `{ error: { code, message, details? } }`. */
export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** One invalid field, from validate(): where it was, its dotted path, and why. */
export interface FieldIssue {
  source: 'body' | 'query' | 'params';
  field: string; // e.g. "players" or "address.zipcode"; "" for the whole value
  message: string;
  code: string; // Zod issue code, e.g. "too_big", "invalid_type"
}

interface AppErrorOptions {
  code?: string;
  details?: unknown;
  cause?: unknown;
}

/**
 * An error the API means to send to the client. Throw one (or a subclass) from
 * any handler or service; errorHandler turns it into `status` + ErrorBody.
 * Anything else that reaches errorHandler is a 500 and its message stays private.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, options: AppErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.status = status;
    this.code = options.code ?? code;
    this.details = options.details;
  }

  toBody(): ErrorBody {
    const { code, message, details } = this;
    return { error: details === undefined ? { code, message } : { code, message, details } };
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Bad request', options?: AppErrorOptions) {
    super(400, 'bad_request', message, options);
  }
}

/** 400 with field-level details; thrown by validate(). */
export class ValidationError extends BadRequestError {
  declare readonly details: FieldIssue[];
  constructor(details: FieldIssue[], message = 'Request validation failed') {
    super(message, { code: 'validation_failed', details });
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required', options?: AppErrorOptions) {
    super(401, 'unauthorized', message, options);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Not allowed', options?: AppErrorOptions) {
    super(403, 'forbidden', message, options);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Not found', options?: AppErrorOptions) {
    super(404, 'not_found', message, options);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Conflict', options?: AppErrorOptions) {
    super(409, 'conflict', message, options);
  }
}

/** 422: the request is well-formed but its values don't make sense together. */
export class UnprocessableError extends AppError {
  constructor(message = 'Unprocessable request', options?: AppErrorOptions) {
    super(422, 'unprocessable', message, options);
  }
}
