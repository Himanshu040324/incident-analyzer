// One error shape for the whole API: { error: "<message>", code: "<machine_code>" }.

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const badRequest = (message, code = "invalid_request") => new ApiError(400, code, message);

// Terminal middleware for unknown routes.
function notFoundHandler(req, res) {
  res.status(404).json({ error: "Not found", code: "not_found" });
}

// Central error handler (must be registered last, with four arguments).
function createErrorHandler(logger) {
  return function errorHandler(err, req, res, next) {
    if (res.headersSent) return next(err);

    if (err instanceof ApiError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    // body-parser: malformed JSON, body too large
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Request body is not valid JSON", code: "invalid_json" });
    }
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ error: "Request body too large", code: "payload_too_large" });
    }

    logger.error({ err }, "Unhandled request error");
    res.status(500).json({ error: "Internal Server Error", code: "internal_error" });
  };
}

module.exports = { ApiError, badRequest, notFoundHandler, createErrorHandler };
