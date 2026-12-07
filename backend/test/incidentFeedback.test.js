const { ObjectId } = require("mongodb");
const { recordFeedback, VERDICTS } = require("../src/incidentLifecycle");
const { readDecisions, OUTCOMES } = require("../src/detectorDecisions");
const { createFakeCollection } = require("./helpers/fakes");

test("stores verdict, trimmed note and time", async () => {
  const _id = new ObjectId();
  const col = createFakeCollection([{ _id, status: "open" }]);
  const at = new Date("2026-01-01T00:00:00Z");
  const r = await recordFeedback(col, _id, "false_alarm", "  deploy  ", at);
  expect(r.ok).toBe(true);
  expect(col.docs[0].feedback).toEqual({ verdict: "false_alarm", note: "deploy", at });
});

test("the last verdict wins", async () => {
  const _id = new ObjectId();
  const col = createFakeCollection([{ _id }]);
  await recordFeedback(col, _id, "false_alarm");
  await recordFeedback(col, _id, "confirmed");
  expect(col.docs[0].feedback.verdict).toBe("confirmed");
});

test("rejects unknown verdicts (including prototype names) and unknown incidents", async () => {
  const col = createFakeCollection([]);
  for (const v of ["maybe", undefined, 5, "toString"]) expect(await recordFeedback(col, new ObjectId(), v)).toEqual({ ok: false, code: "invalid_verdict" });
  expect(await recordFeedback(col, new ObjectId(), "confirmed")).toEqual({ ok: false, code: "not_found" });
  expect(VERDICTS).toEqual(["false_alarm", "confirmed"]);
});

test("a very long note is truncated", async () => {
  const _id = new ObjectId();
  const col = createFakeCollection([{ _id }]);
  await recordFeedback(col, _id, "confirmed", "x".repeat(5000));
  expect(col.docs[0].feedback.note).toHaveLength(500);
});

test("readDecisions fills in zeros and totals", async () => {
  const redis = { hgetall: async () => ({ both_flag: "3", ml_only: "2", junk: "9" }) };
  const d = await readDecisions(redis);
  expect(d).toMatchObject({ both_flag: 3, ml_only: 2, rule_only: 0, total: 5 });
  expect(Object.keys(d)).toEqual([...OUTCOMES, "total"]);
});
