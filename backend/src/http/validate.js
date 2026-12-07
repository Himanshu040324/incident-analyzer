// Request validation: each function takes req.query (or a body) and returns clean,
// typed values or throws ApiError(400). No I/O.
const { badRequest } = require("./errors");

const LOG_LEVELS = ["DEBUG", "INFO", "WARN", "ERROR", "CRITICAL"];
const INCIDENT_STATUSES = ["open", "acknowledged", "resolved"];

const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;
const ES_MAX_WINDOW = 10000; // Elasticsearch refuses from + size above this

// Query values must be single strings: ?level=A&level=B arrives as an array.
function single(query, name) {
  const v = query[name];
  if (v === undefined || v === "") return undefined;
  if (typeof v !== "string") throw badRequest(`"${name}" must be a single value`, "invalid_query");
  return v;
}

function intParam(query, name, { min, max, fallback }) {
  const raw = single(query, name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw badRequest(`"${name}" must be a whole number`, "invalid_query");
  const n = Number(raw);
  if (n < min || n > max) throw badRequest(`"${name}" must be between ${min} and ${max}`, "invalid_query");
  return n;
}

function dateParam(query, name) {
  const raw = single(query, name);
  if (raw === undefined) return undefined;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) throw badRequest(`"${name}" must be a valid date`, "invalid_query");
  return new Date(t).toISOString();
}

function pagination(query, { defaultSize = DEFAULT_PAGE_SIZE, sizeName = "size" } = {}) {
  const size = intParam(query, sizeName, { min: 1, max: MAX_PAGE_SIZE, fallback: defaultSize });
  const page = intParam(query, "page", { min: 1, max: ES_MAX_WINDOW, fallback: 1 });
  return { page, size, offset: (page - 1) * size };
}

// GET /api/logs
function parseLogQuery(query) {
  const { page, size, offset } = pagination(query);
  if (offset + size > ES_MAX_WINDOW) {
    throw badRequest(`page * size may not exceed ${ES_MAX_WINDOW}; narrow the search with from/to instead`, "invalid_query");
  }

  const service = single(query, "service");
  if (service !== undefined && !/^[\w.-]{1,100}$/.test(service)) {
    throw badRequest('"service" may only contain letters, digits, ".", "_" and "-"', "invalid_query");
  }

  const level = single(query, "level")?.toUpperCase();
  if (level !== undefined && !LOG_LEVELS.includes(level)) {
    throw badRequest(`"level" must be one of ${LOG_LEVELS.join(", ")}`, "invalid_query");
  }

  const q = single(query, "q");
  if (q !== undefined && q.length > 200) throw badRequest('"q" may be at most 200 characters', "invalid_query");

  const from = dateParam(query, "from");
  const to = dateParam(query, "to");
  if (from && to && from > to) throw badRequest('"from" must not be after "to"', "invalid_query");

  return { page, size, offset, service, level, q, from, to };
}

// GET /api/incidents
function parseIncidentQuery(query) {
  const { page, size, offset } = pagination(query, { sizeName: "limit" });
  const status = single(query, "status") ?? "open";
  if (status !== "all" && !INCIDENT_STATUSES.includes(status)) {
    throw badRequest(`"status" must be one of ${[...INCIDENT_STATUSES, "all"].join(", ")}`, "invalid_query");
  }
  return { page, limit: size, offset, status };
}

module.exports = { parseLogQuery, parseIncidentQuery, LOG_LEVELS, INCIDENT_STATUSES, MAX_PAGE_SIZE, ES_MAX_WINDOW };
