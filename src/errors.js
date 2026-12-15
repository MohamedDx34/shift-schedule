'use strict';

/** An error that is safe to show the client. Rendered as { error: { code, message, fields?, retryAfter? } }. */
class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = extra.fields || null;
    this.retryAfter = extra.retryAfter || 0;
  }
}

const E = {
  /** `fields` maps an input name to its message; the front-end shows each under the matching input. */
  validation: (fields, message = 'Please check the highlighted fields.') => new ApiError(400, 'validation', message, { fields }),
  badRequest: (message) => new ApiError(400, 'bad_request', message),
  unauthorized: (message = 'Please sign in.') => new ApiError(401, 'unauthorized', message),
  forbidden: (message = "You don't have permission to do that.") => new ApiError(403, 'forbidden', message),
  notFound: (message = 'Not found.') => new ApiError(404, 'not_found', message),
  conflict: (code, message, fields) => new ApiError(409, code, message, { fields }),
  tooMany: (code, message, retryAfter) => new ApiError(429, code, message, { retryAfter }),
};

module.exports = { ApiError, E };
