// import 
const crypto = require("crypto");

// all micro services in system (on the microservices logs/errors occurs)
const SERVICES = {
  "api-gateway": {
    errors: [
      "Rate limiter backend unavailable",
      "TLS handshake failed with client",
      "Request routing table out of date",
    ],
    warns: ["Slow upstream response >2s", "Request queue depth high"],
    infos: ["Request routed", "Health check passed"],
  },

  "order-service": {
    errors: [
      "Failed to create order: DB write timeout",
      "Order validation failed: invalid SKU",
      "Inventory reservation conflict",
    ],
    warns: ["Order processing slow: >2s", "Retry attempt 2/3"],
    infos: ["Order created successfully", "Order status updated"],
  },

  "payment-service": {
    errors: [
      "DB connection timeout after 30s",
      "Payment gateway returned 503",
      "Retry limit exceeded: transaction failed",
    ],
    warns: ["Payment processing >3s", "Fallback gateway used"],
    infos: ["Payment processed", "Refund initiated"],
  },

  "auth-service": {
    errors: [
      "JWT verification failed: invalid signature",
      "Redis session store unreachable",
      "Too many failed login attempts: IP blocked",
    ],
    warns: ["Token expiring soon", "Unusual login location"],
    infos: ["User authenticated", "Token refreshed"],
  },

  "delivery-service": {
    errors: [
      "Delivery partner API timeout",
      "GPS coordinates out of range",
      "Delivery slot allocation failed",
    ],
    warns: ["Delivery delayed >15min", "Driver location stale"],
    infos: ["Delivery assigned", "Delivery completed"],
  },
};

// Generates a unique trace ID for an entire request
function generateTraceId() {
  return crypto.randomUUID();
}

// `messageOverride` is used for cascading failures ("Upstream payment-service failed").
function generateLog(serviceName, level, traceId = generateTraceId(), messageOverride = null) {
  const pool = SERVICES[serviceName];

  const messages = {
    ERROR: pool.errors,
    CRITICAL: pool.errors,
    WARN: pool.warns,
    INFO: pool.infos,
  };

  const messagePool = messages[level] || pool.infos;
  const message =
    messageOverride ?? messagePool[Math.floor(Math.random() * messagePool.length)];

  return {
    service: serviceName,
    level,
    message,
    timestamp: new Date().toISOString(),
    traceId, // Use the provided traceId
    requestId: crypto.randomUUID().split("-")[0],
    environment: "production",
    metadata: {
      host: `${serviceName}-pod-${Math.floor(Math.random() * 5) + 1}`,
      region: "ap-south-1",
      version: "2.1.4",
    },
  };
}

module.exports = {
  generateLog,
  generateTraceId,
  SERVICES,
};