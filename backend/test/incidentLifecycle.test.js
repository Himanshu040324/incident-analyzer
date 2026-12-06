const { ObjectId } = require("mongodb");
const { transitionIncident, recordRecurrence } = require("../src/incidentLifecycle");
const { createFakeCollection } = require("./helpers/fakes");

const mk = (over = {}) => ({
  _id: new ObjectId(),
  fingerprint: "fp1",
  service: "svc",
  severity: "WARNING",
  status: "open",
  count: 6,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  acknowledgedAt: null,
  resolvedAt: null,
  ...over,
});

describe("transitionIncident: every legal and illegal transition", () => {
  const cases = [
    // [from, action, expected]
    ["open", "acknowledge", "acknowledged"],
    ["acknowledged", "resolve", "resolved"],
    ["open", "resolve", "conflict"],
    ["acknowledged", "acknowledge", "conflict"],
    ["resolved", "acknowledge", "conflict"],
    ["resolved", "resolve", "conflict"],
  ];

  test.each(cases)("%s + %s -> %s", async (from, action, expected) => {
    const inc = mk({ status: from });
    const col = createFakeCollection([inc]);
    const r = await transitionIncident(col, inc._id, action);

    if (expected === "conflict") {
      expect(r).toEqual({ ok: false, code: "conflict", status: from });
      expect(col.docs[0].status).toBe(from); // unchanged
    } else {
      expect(r.ok).toBe(true);
      expect(r.incident.status).toBe(expected);
    }
  });

  test("stamps acknowledgedAt / resolvedAt with the given time", async () => {
    const inc = mk();
    const col = createFakeCollection([inc]);
    const t1 = new Date("2026-02-01T10:00:00Z");
    const t2 = new Date("2026-02-01T11:00:00Z");

    const ack = await transitionIncident(col, inc._id, "acknowledge", t1);
    expect(ack.incident.acknowledgedAt).toEqual(t1);
    const res = await transitionIncident(col, inc._id, "resolve", t2);
    expect(res.incident.resolvedAt).toEqual(t2);
  });

  test("unknown incident -> not_found", async () => {
    const col = createFakeCollection([]);
    expect(await transitionIncident(col, new ObjectId(), "acknowledge")).toEqual({ ok: false, code: "not_found" });
  });

  test.each([undefined, null, "", "delete", "__proto__", 42, {}])("invalid action %p", async (action) => {
    const inc = mk();
    const col = createFakeCollection([inc]);
    expect(await transitionIncident(col, inc._id, action)).toEqual({ ok: false, code: "invalid_action" });
  });

  test("concurrent acknowledges: exactly one wins", async () => {
    const inc = mk();
    const col = createFakeCollection([inc]);
    const results = await Promise.all([
      transitionIncident(col, inc._id, "acknowledge"),
      transitionIncident(col, inc._id, "acknowledge"),
      transitionIncident(col, inc._id, "acknowledge"),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.code === "conflict")).toHaveLength(2);
  });
});

describe("recordRecurrence", () => {
  const alert = { severity: "WARNING", timestamp: "2026-01-01T00:05:00.000Z" };

  test("increments count and sets lastSeenAt on an open incident", async () => {
    const inc = mk();
    const col = createFakeCollection([inc]);
    const r = await recordRecurrence(col, "fp1", alert);
    expect(r.count).toBe(7);
    expect(r.lastSeenAt).toEqual(new Date(alert.timestamp));
  });

  test("also updates an acknowledged incident", async () => {
    const col = createFakeCollection([mk({ status: "acknowledged" })]);
    expect(await recordRecurrence(col, "fp1", alert)).not.toBeNull();
  });

  test("ignores resolved incidents and returns null", async () => {
    const col = createFakeCollection([mk({ status: "resolved" })]);
    expect(await recordRecurrence(col, "fp1", alert)).toBeNull();
    expect(col.docs[0].count).toBe(6);
  });

  test("returns null when the fingerprint is unknown", async () => {
    const col = createFakeCollection([mk()]);
    expect(await recordRecurrence(col, "other", alert)).toBeNull();
  });

  test("escalates WARNING -> CRITICAL", async () => {
    const col = createFakeCollection([mk()]);
    const r = await recordRecurrence(col, "fp1", { ...alert, severity: "CRITICAL" });
    expect(r.severity).toBe("CRITICAL");
    expect(col.docs[0].severity).toBe("CRITICAL");
  });

  test("never downgrades CRITICAL -> WARNING", async () => {
    const col = createFakeCollection([mk({ severity: "CRITICAL" })]);
    const r = await recordRecurrence(col, "fp1", alert);
    expect(r.severity).toBe("CRITICAL");
    expect(col.docs[0].severity).toBe("CRITICAL");
  });

  test("targets the newest active incident when several match", async () => {
    const older = mk({ createdAt: new Date("2026-01-01") });
    const newer = mk({ createdAt: new Date("2026-01-02") });
    const col = createFakeCollection([older, newer]);
    const r = await recordRecurrence(col, "fp1", alert);
    expect(String(r._id)).toBe(String(newer._id));
  });
});
