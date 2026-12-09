const { createTopology } = require("../src/topology");
const { collectGraph, rankCandidates, buildIncidentGraph } = require("../src/rootCause");

const topology = createTopology({
  services: {
    "api-gateway": { dependsOn: ["order-service", "auth-service"] },
    "order-service": { dependsOn: ["payment-service"] },
    "payment-service": { dependsOn: [] },
    "auth-service": { dependsOn: [] },
  },
});

const T0 = Date.parse("2026-01-01T00:00:00Z");
const node = (id, service, offsetS = 0, sampledTraces = 1) => ({
  id,
  service,
  firstSeenAt: new Date(T0 + offsetS * 1000),
  sampledTraces,
});
const edge = (source, target, traceId = "t1") => ({ source, target, traceId });

describe("rankCandidates", () => {
  test("chain A -> B -> C: the incident nothing points at wins, with reasons", () => {
    const nodes = [node("pay", "payment-service", 0), node("ord", "order-service", 2), node("gw", "api-gateway", 4)];
    const edges = [edge("pay", "ord"), edge("ord", "gw")];
    const [top, ...rest] = rankCandidates({ nodes, edges, topology });

    expect(top.incidentId).toBe("pay");
    expect(rest).toHaveLength(0); // only incidents without an incoming link compete
    expect(top.confidence).toBe(1);
    expect(top.reasons.join(" ")).toMatch(/2 of 2 other incident/);
    expect(top.reasons.join(" ")).toMatch(/calls no other service/);
  });

  test("two competing roots: the one explaining more traces and opening earlier ranks first", () => {
    const nodes = [
      node("pay", "payment-service", 0),
      node("auth", "auth-service", 1),
      node("ord", "order-service", 2),
      node("gw", "api-gateway", 3),
    ];
    const edges = [edge("pay", "ord", "t1"), edge("pay", "ord", "t2"), edge("ord", "gw", "t1"), edge("auth", "gw", "t3")];
    const ranked = rankCandidates({ nodes, edges, topology });

    expect(ranked.map((c) => c.incidentId)).toEqual(["pay", "auth"]);
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
    expect(ranked[0].confidence + ranked[1].confidence).toBeCloseTo(1, 2);
    expect(ranked[0].confidence).toBeGreaterThan(0.5);
  });

  test("depth favours the deeper dependency even when it opened later", () => {
    // gateway and payment compete; payment opened later but sits at the bottom of the chain
    const nodes = [node("gw", "api-gateway", 0), node("pay", "payment-service", 5), node("x", "auth-service", 6)];
    const edges = [edge("gw", "x", "t1"), edge("pay", "x", "t2")];
    const ranked = rankCandidates({ nodes, edges, topology });
    const byId = Object.fromEntries(ranked.map((c) => [c.incidentId, c]));
    expect(byId.pay.signals.depth).toBe(1);
    expect(byId.gw.signals.depth).toBe(0);
  });

  test("a link backed by too few of the effect's traces is coincidence, not a cause", () => {
    // order has 5 sampled traces; the "cause" explains only 1 of them
    const nodes = [node("pay", "payment-service", 0, 5), node("noise", "auth-service", 1, 1), node("ord", "order-service", 2, 5)];
    const edges = [
      edge("pay", "ord", "t1"), edge("pay", "ord", "t2"), edge("pay", "ord", "t3"),
      edge("noise", "ord", "t4"),
    ];
    const ranked = rankCandidates({ nodes, edges, topology });
    // "noise" is a root and keeps only its own (strong, 1/5 -> weak) link, so it stays a candidate,
    // but the strong cause must win
    expect(ranked[0].incidentId).toBe("pay");
  });

  test("weakly supported links do not disqualify the real root", () => {
    // delivery really broke (root, explains gw in 3/3). order only coincides in 1 of 5 delivery traces.
    const nodes = [node("ord", "order-service", 0, 1), node("del", "payment-service", 1, 5), node("gw", "api-gateway", 2, 3)];
    const edges = [edge("ord", "del", "t1"), edge("del", "gw", "t1"), edge("del", "gw", "t2"), edge("del", "gw", "t3")];
    const ranked = rankCandidates({ nodes, edges, topology });
    expect(ranked.map((c) => c.incidentId)).toContain("del");
    expect(ranked[0].incidentId).toBe("del");
  });

  test("when every link is weak, it falls back to them and says so", () => {
    const nodes = [node("pay", "payment-service", 0, 1), node("ord", "order-service", 1, 5)];
    const [c] = rankCandidates({ nodes, edges: [edge("pay", "ord")], topology });
    expect(c.incidentId).toBe("pay");
    expect(c.reasons.join(" ")).toMatch(/weak evidence/);
  });

  test("earlier opening breaks a tie between otherwise equal candidates", () => {
    // two independent roots of equal depth, each explaining one trace of the same effect
    const nodes = [node("a1", "auth-service", 0), node("a2", "auth-service", 10), node("gw", "api-gateway", 11, 2)];
    const edges = [edge("a1", "gw", "t1"), edge("a2", "gw", "t2")];
    const [first, second] = rankCandidates({ nodes, edges, topology });
    expect(first.incidentId).toBe("a1");
    expect(first.signals.earliest).toBe(1);
    expect(second.signals.earliest).toBeCloseTo(0.091, 2);
    expect(first.score).toBeGreaterThan(second.score);
  });

  test("with only weak links the graph still names a root instead of nothing", () => {
    const nodes = [node("pay", "payment-service", 0, 1), node("ord", "order-service", 1, 5)];
    expect(rankCandidates({ nodes, edges: [edge("pay", "ord")], topology })).toHaveLength(1);
  });

  test("each signal is exposed and stays within 0..1", () => {
    const nodes = [node("pay", "payment-service", 0), node("ord", "order-service", 5)];
    const [c] = rankCandidates({ nodes, edges: [edge("pay", "ord")], topology });
    for (const v of Object.values(c.signals)) expect(v).toBeGreaterThanOrEqual(0), expect(v).toBeLessThanOrEqual(1);
    expect(c.score).toBeGreaterThan(0);
    expect(c.score).toBeLessThanOrEqual(1);
  });

  test("a cycle of links still terminates and every member is a candidate", () => {
    const nodes = [node("a", "order-service", 0), node("b", "payment-service", 1)];
    const ranked = rankCandidates({ nodes, edges: [edge("a", "b"), edge("b", "a", "t2")], topology });
    expect(ranked).toHaveLength(2);
    expect(ranked[0].reasons.join(" ")).toMatch(/cycle/);
  });

  test("no links means no candidates (nothing to attribute)", () => {
    expect(rankCandidates({ nodes: [node("a", "order-service")], edges: [], topology })).toEqual([]);
  });

  test("a lone incident in a chain of equal depth does not divide by zero", () => {
    const flat = createTopology({ services: { a: {}, b: {} } });
    const [c] = rankCandidates({ nodes: [node("x", "a", 0), node("y", "b", 0)], edges: [edge("x", "y")], topology: flat });
    expect(Number.isFinite(c.score)).toBe(true);
  });
});

describe("collectGraph", () => {
  const link = (s, t, traceId = "t1") => ({ sourceIncidentId: s, targetIncidentId: t, traceId, delayMs: 100 });

  const loaderFor = (links) => async (id) => links.filter((l) => l.sourceIncidentId === id || l.targetIncidentId === id);

  test("walks both directions from any incident in the chain", async () => {
    const links = [link("a", "b"), link("b", "c")];
    const { ids, edges } = await collectGraph({ startId: "b", loadLinks: loaderFor(links) });
    expect(ids.sort()).toEqual(["a", "b", "c"]);
    expect(edges).toHaveLength(2);
  });

  test("terminates on cyclic links", async () => {
    const links = [link("a", "b"), link("b", "c"), link("c", "a")];
    const { ids, edges } = await collectGraph({ startId: "a", loadLinks: loaderFor(links) });
    expect(ids.sort()).toEqual(["a", "b", "c"]);
    expect(edges).toHaveLength(3);
  });

  test("caps the graph size, flags it, and drops edges to omitted incidents", async () => {
    const links = Array.from({ length: 20 }, (_, i) => link("hub", `n${i}`));
    const { ids, edges, truncated } = await collectGraph({ startId: "hub", loadLinks: loaderFor(links), maxNodes: 5 });
    expect(ids).toHaveLength(5);
    expect(truncated).toBe(true);
    expect(edges).toHaveLength(4);
    for (const e of edges) expect(ids).toContain(e.targetIncidentId);
  });

  test("does not flag a graph that fits exactly", async () => {
    const links = [link("a", "b")];
    expect((await collectGraph({ startId: "a", loadLinks: loaderFor(links), maxNodes: 2 })).truncated).toBe(false);
  });
});

describe("buildIncidentGraph", () => {
  test("assembles nodes, one drawn edge per pair, and rootId from the best candidate", async () => {
    const docs = {
      pay: { _id: "pay", service: "payment-service", firstSeenAt: new Date(T0), errorType: "x", count: 9 },
      ord: { _id: "ord", service: "order-service", firstSeenAt: new Date(T0 + 2000), errorType: "y", count: 7, traces: [{}, {}, {}, {}] },
    };
    const links = [
      { sourceIncidentId: "pay", targetIncidentId: "ord", traceId: "t1", delayMs: 100 },
      { sourceIncidentId: "pay", targetIncidentId: "ord", traceId: "t2", delayMs: 300 },
    ];
    const graph = await buildIncidentGraph({
      startId: "ord",
      topology,
      loadLinks: async (id) => links.filter((l) => l.sourceIncidentId === id || l.targetIncidentId === id),
      loadIncidents: async (ids) => ids.map((id) => docs[id]),
    });

    expect(graph.rootId).toBe("pay");
    expect(graph.rootCandidates[0].incidentId).toBe("pay");
    expect(graph.edges).toEqual([{ source: "pay", target: "ord", traceId: "t1", traces: 2, delayMs: 200, support: 0.5 }]);
    expect(graph.nodes.map((n) => n.id)).toEqual(["pay", "ord"]);
    expect(graph.truncated).toBe(false);
  });

  test("an incident with no links falls back to itself and has no candidates", async () => {
    const graph = await buildIncidentGraph({
      startId: "solo",
      topology,
      loadLinks: async () => [],
      loadIncidents: async () => [{ _id: "solo", service: "auth-service", firstSeenAt: new Date(T0) }],
    });
    expect(graph.rootId).toBe("solo");
    expect(graph.rootCandidates).toEqual([]);
  });
});
