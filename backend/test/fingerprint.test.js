const { buildFingerprint } = require("../src/fingerprint");

const base = { service: "payment-service", errorType: "DB timeout", severity: "WARNING" };

describe("buildFingerprint (current definition)", () => {
  test("is deterministic", () => {
    expect(buildFingerprint(base)).toBe(buildFingerprint({ ...base }));
  });

  test("is a 32-char hex md5 digest", () => {
    expect(buildFingerprint(base)).toMatch(/^[0-9a-f]{32}$/);
  });

  test("differs by service", () => {
    expect(buildFingerprint(base)).not.toBe(buildFingerprint({ ...base, service: "auth-service" }));
  });

  test("differs by errorType", () => {
    expect(buildFingerprint(base)).not.toBe(buildFingerprint({ ...base, errorType: "other" }));
  });

  test("ignores fields that are not part of the key", () => {
    expect(buildFingerprint(base)).toBe(buildFingerprint({ ...base, count: 99, traceIds: ["x"] }));
  });

  // Documents the Phase 2b problem: severity currently splits one incident in two.
  test("currently differs by severity (to be removed in Phase 2b)", () => {
    expect(buildFingerprint(base)).not.toBe(buildFingerprint({ ...base, severity: "CRITICAL" }));
  });
});
