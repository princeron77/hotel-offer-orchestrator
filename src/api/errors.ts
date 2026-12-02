import type { ErrorRequestHandler, RequestHandler } from 'express';

/** An error with an HTTP status and a stable code that clients can branch on. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The underlying error. Logged, never sent to the client. */
    readonly cause?: unknown,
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
    if (error.status >= 500) req.log.warn({ code: error.code, err: error.cause }, error.message);
    res.status(error.status).json({ error: error.code, message: error.message, requestId });
    return;
  }
  // express.json() errors carry a 4xx status: 400 for malformed JSON, 413 for a body over the limit.
  const status = typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : 500;
  if (status >= 400 && status < 500) {
    const tooLarge = status === 413;
    res.status(status).json({
      error: tooLarge ? 'PAYLOAD_TOO_LARGE' : 'INVALID_BODY',
      message: tooLarge ? 'Request body is too large' : 'Request body is not valid JSON',
      requestId,
    });
    return;
  }
  req.log.error({ err: error }, 'unhandled error');
  res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Unexpected error', requestId });
};
