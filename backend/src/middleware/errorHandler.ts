import { Request, Response, NextFunction } from 'express';
import multer from 'multer';

export interface ErrorResponse {
  status: number;
  error: string;
}

function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

// Map a MulterError to a client-facing status + message. `maxFileSize` is the
// route's configured limit so the message can name it.
export function multerErrorResponse(err: multer.MulterError, maxFileSize?: number): ErrorResponse {
  switch (err.code) {
    case 'LIMIT_FILE_SIZE':
      return {
        status: 413,
        error: maxFileSize ? `File too large (max ${formatBytes(maxFileSize)})` : 'File too large',
      };
    case 'LIMIT_UNEXPECTED_FILE':
      return {
        status: 400,
        error: err.field
          ? `Unexpected file field "${err.field}"; upload the file as "file"`
          : 'Unexpected file field; upload the file as "file"',
      };
    case 'LIMIT_FILE_COUNT':
      return { status: 400, error: 'Too many files; upload a single file' };
    default:
      // Multer's own messages ("Too many parts", "Field name too long", ...)
      // are short, fixed strings and safe to show.
      return { status: 400, error: `Invalid upload: ${err.message}` };
  }
}

// Map any error to a JSON-safe status + message. Never includes stack traces;
// 5xx errors get a generic message so internals don't leak.
export function toErrorResponse(err: unknown): ErrorResponse {
  if (err instanceof multer.MulterError) {
    return multerErrorResponse(err);
  }

  const e = (err ?? {}) as { status?: unknown; statusCode?: unknown; type?: unknown; expose?: unknown; message?: unknown };
  const rawStatus = typeof e.status === 'number' ? e.status : e.statusCode;
  const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;

  if (status >= 500) {
    return { status, error: 'Internal server error' };
  }

  // body-parser errors (express.json / urlencoded)
  switch (e.type) {
    case 'entity.parse.failed':
      return { status, error: 'Malformed JSON in request body' };
    case 'entity.too.large':
      return { status, error: 'Request body too large' };
    case 'encoding.unsupported':
    case 'charset.unsupported':
      return { status, error: 'Unsupported request encoding' };
  }

  // http-errors marks client-safe messages with `expose`
  if (e.expose === true && typeof e.message === 'string' && e.message) {
    return { status, error: e.message };
  }
  return { status, error: 'Request failed' };
}

// Final Express error handler: every unhandled error becomes JSON.
export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) {
    return next(err);
  }
  const { status, error } = toErrorResponse(err);
  if (status >= 500) {
    console.error('Unhandled error on %s %s:', req.method, req.originalUrl, err);
  }
  res.status(status).json({ error });
}

// 404 for unmatched /api routes, so they don't get Express's HTML "Cannot GET"
export function apiNotFound(req: Request, res: Response) {
  res.status(404).json({ error: 'Not found' });
}
