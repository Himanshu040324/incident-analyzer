const { buildFingerprint, normalizeMessage } = require("../src/fingerprint");

const base = { service: "payment-service", errorType: "DB timeout", severity: "WARNING" };

describe("normalizeMessage", () => {
  test("collapses numbers so durations don't create new error types", () => {
    expect(normalizeMessage("timeout after 3021ms")).toBe(normalizeMessage("timeout after 2987ms"));
    expect(normalizeMessage("DB connection timeout after 30s")).toBe("db connection timeout after <n>s");
  });

  test("replaces UUIDs", () => {
    expect(normalizeMessage("order 123e4567-e89b-12d3-a456-426614174000 failed")).toBe("order <uuid> failed");
  });

  test("replaces IPv4 addresses, with or without port", () => {
    expect(normalizeMessage("connect to 10.0.3.17:5432 refused")).toBe("connect to <ip> refused");
  });

  test("replaces long hex ids but leaves ordinary words alone", () => {
    expect(normalizeMessage("trace a1b2c3d4e5f6 lost")).toBe("trace <id> lost");
    expect(normalizeMessage("defaced")).toBe("defaced"); // hex-only letters, no digit
  });

  test("is case- and whitespace-insensitive", () => {
    expect(normalizeMessage("  Payment   Gateway returned 503 ")).toBe("payment gateway returned <n>");
  });

  test("handles null/undefined", () => {
    expect(normalizeMessage(undefined)).toBe("");
    expect(normalizeMessage(null)).toBe("");
  });

  test("keeps genuinely different messages different", () => {
    expect(normalizeMessage("Payment gateway returned 503")).not.toBe(normalizeMessage("Retry limit exceeded"));
  });
});

describe("buildFingerprint", () => {
  test("is deterministic and a 32-char hex digest", () => {
    expect(buildFingerprint(base)).toBe(buildFingerprint({ ...base }));
    expect(buildFingerprint(base)).toMatch(/^[0-9a-f]{32}$/);
  });

  test("differs by service and by error type", () => {
    expect(buildFingerprint(base)).not.toBe(buildFingerprint({ ...base, service: "auth-service" }));
    expect(buildFingerprint(base)).not.toBe(buildFingerprint({ ...base, errorType: "other" }));
  });

  test("ignores severity: an escalation is the same incident", () => {
    expect(buildFingerprint(base)).toBe(buildFingerprint({ ...base, severity: "CRITICAL" }));
  });

  test("treats messages differing only in numbers as one fingerprint", () => {
    const a = buildFingerprint({ ...base, errorType: "timeout after 3021ms" });
    const b = buildFingerprint({ ...base, errorType: "timeout after 2987ms" });
    expect(a).toBe(b);
  });

  test("ignores fields that are not part of the key", () => {
    expect(buildFingerprint(base)).toBe(buildFingerprint({ ...base, count: 99, traceIds: ["x"] }));
  });
});
