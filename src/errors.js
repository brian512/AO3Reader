/**
 * Typed application errors shared by CLI, Web server, fetchers and parser.
 * Each error code maps to a stable process exit code (for agents) and an HTTP
 * status (for the WebUI).
 */

const ERROR_META = {
  INVALID_ARGUMENT: { exit: 2, http: 400 },
  INVALID_URL: { exit: 2, http: 400 },
  CONFIG_ERROR: { exit: 2, http: 500 },
  RATE_LIMITED: { exit: 3, http: 429 },
  LOCK_TIMEOUT: { exit: 3, http: 503 },
  PLATFORM_BLOCKED: { exit: 4, http: 403 },
  NOT_FOUND: { exit: 5, http: 404 },
  LOGIN_REQUIRED: { exit: 6, http: 403 },
  RESTRICTED: { exit: 6, http: 403 },
  SCRAPLING_UNAVAILABLE: { exit: 7, http: 503 },
  SCRAPLING_FAILED: { exit: 1, http: 502 },
  UPSTREAM_ERROR: { exit: 1, http: 502 },
  FETCH_FAILED: { exit: 1, http: 502 },
  PARSE_ERROR: { exit: 1, http: 502 },
  CACHE_CORRUPT: { exit: 1, http: 500 },
  INTERNAL: { exit: 1, http: 500 },
};

export class AppError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = ERROR_META[code] ? code : 'INTERNAL';
    this.exitCode = options.exitCode ?? ERROR_META[this.code].exit;
    this.httpStatus = options.httpStatus ?? ERROR_META[this.code].http;
    this.retryAtMs = options.retryAtMs ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.details = options.details;
  }

  toJSON(now = Date.now()) {
    const out = { code: this.code, message: this.message };
    if (this.retryAtMs != null) {
      out.retryAt = new Date(this.retryAtMs).toISOString();
      out.retryAfterSeconds = Math.max(0, Math.ceil((this.retryAtMs - now) / 1000));
    } else if (this.retryAfterMs != null) {
      out.retryAfterSeconds = Math.max(0, Math.ceil(this.retryAfterMs / 1000));
    }
    if (this.details !== undefined) out.details = this.details;
    return out;
  }

  toResponseJSON(now = Date.now()) {
    return { ok: false, error: this.toJSON(now) };
  }
}

export function toAppError(error) {
  if (error instanceof AppError) return error;
  const message = error && error.message ? error.message : String(error);
  return new AppError('INTERNAL', message, { cause: error });
}

export function rateLimitedError(message, retryAtMs) {
  return new AppError('RATE_LIMITED', message, {
    retryAtMs,
    retryAfterMs: retryAtMs != null ? Math.max(0, retryAtMs - Date.now()) : null,
  });
}
