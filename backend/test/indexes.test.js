const { INDEX_SPECS, ensureIndexes } = require("../src/config/indexes");

test("every index has a key and no explicit name (so existing indexes never conflict)", () => {
  for (const specs of Object.values(INDEX_SPECS)) {
    for (const spec of specs) {
      expect(Object.keys(spec.key).length).toBeGreaterThan(0);
      expect(spec.name).toBeUndefined();
    }
  }
});

test("the unique link index is preserved", () => {
  const unique = INDEX_SPECS.incident_links.find((s) => s.unique);
  expect(unique.key).toEqual({ sourceIncidentId: 1, targetIncidentId: 1, traceId: 1 });
});

test("covers the recurrence lookup, the open-incident list and the causal-linker lookup", () => {
  const keys = INDEX_SPECS.incidents.map((s) => JSON.stringify(s.key));
  expect(keys).toContain(JSON.stringify({ fingerprint: 1, status: 1, createdAt: -1 }));
  expect(keys).toContain(JSON.stringify({ status: 1, createdAt: -1 }));
  expect(keys).toContain(JSON.stringify({ service: 1, firstSeenAt: -1 }));
});

test("the link sweeper's lookup is indexed", () => {
  const keys = INDEX_SPECS.incidents.map((s) => JSON.stringify(s.key));
  expect(keys).toContain(JSON.stringify({ linkedAt: 1, createdAt: 1 }));
});

test("ensureIndexes creates every collection's indexes", async () => {
  const created = {};
  const db = { collection: (name) => ({ createIndexes: async (specs) => (created[name] = specs) }) };
  await ensureIndexes(db);
  expect(Object.keys(created).sort()).toEqual(["incident_links", "incidents"]);
  expect(created.incidents).toHaveLength(INDEX_SPECS.incidents.length);
});
