import type { ErrorRequestHandler, RequestHandler } from 'express';

/** An error with an HTTP status and a stable code that clients can branch on. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const notFound: RequestHandler = (req, _res, next) => {
  next(new HttpError(404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`));
};

/**
 * Every error leaves the API as { error, message, requestId }.
 * Unexpected errors are logged with their stack and answered with a generic 500, so internals
 * (SQL, stack traces, hostnames) never reach the client.
 */
export const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  const requestId = String(req.id ?? '');
  if (error instanceof HttpError) {
    if (error.status >= 500) req.log.warn({ code: error.code, msg: error.message }, 'request failed');
    res.status(error.status).json({ error: error.code, message: error.message, requestId });
    return;
  }
  // express.json() parse errors carry a status of 400
  if (typeof error === 'object' && error !== null && 'status' in error && error.status === 400) {
    res.status(400).json({ error: 'INVALID_BODY', message: 'Request body is not valid JSON', requestId });
    return;
  }
  req.log.error({ err: error }, 'unhandled error');
  res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Unexpected error', requestId });
};
