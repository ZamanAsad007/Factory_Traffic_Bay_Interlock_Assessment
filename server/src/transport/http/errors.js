import { AppError } from '../../application/errors.js';
import { DomainValidationError } from '../../domain/junctionConfig.js';

/**
 * Wrap async route handlers so rejected promises reach Express error middleware.
 * @param {Function} fn
 */
export function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Express 404 middleware for unmatched API paths.
 */
export function notFoundMiddleware(req, res) {
  res.status(404).json({
    error: {
      code: 'ROUTE_NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found`,
      details: {},
    },
  });
}

/**
 * Global error handler enforcing Section 7 error envelope without leaking stack traces.
 */
// eslint-disable-next-line no-unused-vars
export function errorHandlerMiddleware(err, req, res, next) {
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body',
        details: {},
      },
    });
    return;
  }

  if (err?.type === 'entity.too.large') {
    res.status(413).json({
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request body exceeds size limit',
        details: {},
      },
    });
    return;
  }

  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details ?? {},
      },
    });
    return;
  }

  if (err instanceof DomainValidationError) {
    res.status(400).json({
      error: {
        code: err.code || 'INVALID_JUNCTION_CONFIG',
        message: err.message,
        details: err.details ?? {},
      },
    });
    return;
  }

  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected internal error occurred',
      details: {},
    },
  });
}
