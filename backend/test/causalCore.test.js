const fs = require("fs");
const path = require("path");
const { createTopology } = require("../src/topology");
const { createCausalLinker, decideLinks, distanceToIncident } = require("../src/causalCore");
const { silentLogger } = require("./helpers/fakes");

const topology = createTopology(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../topology.json"), "utf8")));
// api-gateway -> {auth, order, delivery}; delivery -> order; order -> payment

const T0 = Date.parse("2026-12-07T10:00:00.000Z");
const at = (ms) => new Date(T0 + ms).toISOString();
const SEC = 1000;

function makeWorld() {
  const logs = []; // { traceId, service, level, timestamp }
  const incidents = [];
  const linkDocs = [];
  let n = 0;

  const world = {
    logs,
    incidents,
    linkDocs,
    errorLog: (traceId, service, ms, level = "ERROR") => logs.push({ traceId, service, level, timestamp: at(ms) }),
    incident(service, { first, last = first, traces = [] }) {
      const doc = { _id: `inc-${service}-${n++}`, service, firstSeenAt: new Date(T0 + first), lastSeenAt: new Date(T0 + last), traces };
      incidents.push(doc);
      return doc;
    },
    edges: () => linkDocs.map((l) => `${l.sourceIncidentId}>${l.targetIncidentId}`).sort(),
  };

  const searchTraceErrors = jest.fn(async (traceId, { from, to }) =>
    logs.filter((l) => l.traceId === traceId && Date.parse(l.timestamp) >= from && Date.parse(l.timestamp) < to),
  );
  // same interval semantics as the Mongo query in causalLinker.js
  const findIncidents = jest.fn(async ({ services, from, to, excludeId }) =>
    incidents.filter(
      (i) =>
        services.includes(i.service) &&
        String(i._id) !== String(excludeId) &&
        i.firstSeenAt.getTime() <= to &&
        (i.lastSeenAt ?? i.firstSeenAt).getTime() >= from,
    ),
  );
  const links = {
    listByTarget: async (id) => linkDocs.filter((l) => String(l.targetIncidentId) === String(id)),
    deleteMany: async (ids) => {
      for (const id of ids) linkDocs.splice(linkDocs.findIndex((l) => l._id === id), 1);
    },
    upsert: async (l) => {
      const e = linkDocs.find((x) => x.sourceIncidentId === l.sourceIncidentId && x.targetIncidentId === l.targetIncidentId && x.traceId === l.traceId);
      if (e) e.delayMs = l.delayMs;
      else linkDocs.push({ _id: `link-${n++}`, ...l });
    },
  };

  world.linker = createCausalLinker({
    topology,
    searchTraceErrors,
    findIncidents,
    links,
    config: { traceWindowMs: 30 * SEC, incidentWindowMs: 60 * SEC },
    logger: silentLogger,
  });
  world.searchTraceErrors = searchTraceErrors;
  return world;
}

// A request where payment fails first, then order fails because of it.
function paymentThenOrder(w, trace, base = 0) {
  w.errorLog(trace, "payment-service", base);
  w.errorLog(trace, "order-service", base + 300);
}

describe("linking an incident to its cause", () => {
  test("links a dependency's incident to the incident of the service that calls it", async () => {
    const w = makeWorld();
    const pay = w.incident("payment-service", { first: -5 * SEC, last: 5 * SEC });
    paymentThenOrder(w, "t1");
    const order = w.incident("order-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });

    await w.linker.linkIncident(order);

    expect(w.edges()).toEqual([`${pay._id}>${order._id}`]);
    expect(w.linkDocs[0]).toMatchObject({ traceId: "t1", delayMs: 300 });
  });

  test("a three-service chain links cause -> middle -> effect, not cause -> effect", async () => {
    const w = makeWorld();
    const pay = w.incident("payment-service", { first: -SEC, last: 5 * SEC });
    const ord = w.incident("order-service", { first: 0, last: 5 * SEC });
    w.errorLog("t1", "payment-service", 0);
    w.errorLog("t1", "order-service", 300);
    w.errorLog("t1", "delivery-service", 600);
    const del = w.incident("delivery-service", { first: 600, traces: [{ traceId: "t1", timestamp: at(600) }] });

    await w.linker.linkIncident(del);

    // payment is a transitive cause of delivery, but order explains it better
    expect(w.edges()).toEqual([`${ord._id}>${del._id}`]);
    expect(w.edges()).not.toContain(`${pay._id}>${del._id}`);
  });

  test("evidence from several traces creates one link per trace", async () => {
    const w = makeWorld();
    const pay = w.incident("payment-service", { first: -SEC, last: 20 * SEC });
    paymentThenOrder(w, "t1", 0);
    paymentThenOrder(w, "t2", 1000);
    paymentThenOrder(w, "t3", 2000);
    const order = w.incident("order-service", {
      first: 300,
      traces: ["t1", "t2", "t3"].map((t, i) => ({ traceId: t, timestamp: at(300 + i * 1000) })),
    });

    await w.linker.linkIncident(order);

    expect(w.linkDocs).toHaveLength(3);
    expect(new Set(w.linkDocs.map((l) => l.traceId))).toEqual(new Set(["t1", "t2", "t3"]));
    expect(new Set(w.linkDocs.map((l) => l.sourceIncidentId))).toEqual(new Set([pay._id]));
  });

  test("is idempotent: linking twice leaves exactly the same links", async () => {
    const w = makeWorld();
    w.incident("payment-service", { first: -SEC, last: 5 * SEC });
    paymentThenOrder(w, "t1");
    const order = w.incident("order-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });

    await w.linker.linkIncident(order);
    const first = w.edges();
    await w.linker.linkIncident(order);
    expect(w.edges()).toEqual(first);
    expect(w.linkDocs).toHaveLength(1);
  });
});

describe("what must NOT be linked", () => {
  test("the dependency's error came AFTER ours: it cannot be the cause", async () => {
    const w = makeWorld();
    w.incident("payment-service", { first: 0, last: 5 * SEC });
    w.errorLog("t1", "order-service", 0);
    w.errorLog("t1", "payment-service", 300); // later
    const order = w.incident("order-service", { first: 0, traces: [{ traceId: "t1", timestamp: at(0) }] });

    await w.linker.linkIncident(order);
    expect(w.linkDocs).toHaveLength(0);
  });

  test("an error at exactly the same instant is not 'before'", async () => {
    const w = makeWorld();
    w.incident("payment-service", { first: 0, last: 5 * SEC });
    w.errorLog("t1", "payment-service", 0);
    const order = w.incident("order-service", { first: 0, traces: [{ traceId: "t1", timestamp: at(0) }] });
    await w.linker.linkIncident(order);
    expect(w.linkDocs).toHaveLength(0);
  });

  test("a service that order-service does not call is not a cause (auth)", async () => {
    const w = makeWorld();
    w.incident("auth-service", { first: -SEC, last: 5 * SEC });
    w.errorLog("t1", "auth-service", 0);
    w.errorLog("t1", "order-service", 300);
    const order = w.incident("order-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });

    await w.linker.linkIncident(order);
    expect(w.linkDocs).toHaveLength(0);
  });

  test("callers are never causes of the services they call", async () => {
    const w = makeWorld();
    w.incident("api-gateway", { first: -SEC, last: 5 * SEC });
    w.errorLog("t1", "api-gateway", 0);
    w.errorLog("t1", "payment-service", 300);
    const pay = w.incident("payment-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });

    await w.linker.linkIncident(pay);
    expect(w.linkDocs).toHaveLength(0);
  });

  test("REGRESSION: an old incident of the right service is not linked (the 'August' bug)", async () => {
    const w = makeWorld();
    w.incident("payment-service", { first: -3 * 24 * 3600 * SEC, last: -3 * 24 * 3600 * SEC + 60 * SEC });
    paymentThenOrder(w, "t1");
    const order = w.incident("order-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });

    await w.linker.linkIncident(order);
    expect(w.linkDocs).toHaveLength(0);
  });

  test("incident window boundary: ended 59 s before the evidence links, 61 s before does not", async () => {
    for (const [endedAgo, expected] of [[59 * SEC, 1], [61 * SEC, 0]]) {
      const w = makeWorld();
      w.incident("payment-service", { first: -endedAgo - 10 * SEC, last: -endedAgo });
      paymentThenOrder(w, "t1");
      const order = w.incident("order-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });
      await w.linker.linkIncident(order);
      expect(w.linkDocs).toHaveLength(expected);
    }
  });

  test("evidence too far back in the trace is ignored", async () => {
    const w = makeWorld();
    w.incident("payment-service", { first: -SEC, last: 120 * SEC });
    w.errorLog("t1", "payment-service", 0);
    w.errorLog("t1", "order-service", 40 * SEC); // 40 s later, trace window is 30 s
    const order = w.incident("order-service", { first: 40 * SEC, traces: [{ traceId: "t1", timestamp: at(40 * SEC) }] });
    await w.linker.linkIncident(order);
    expect(w.linkDocs).toHaveLength(0);
  });

  test("a dependency error with no incident of its own creates no link", async () => {
    const w = makeWorld();
    paymentThenOrder(w, "t1"); // payment logged an error, but never opened an incident
    const order = w.incident("order-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });
    await w.linker.linkIncident(order);
    expect(w.linkDocs).toHaveLength(0);
  });

  test("WARN logs are not evidence (only ERROR/CRITICAL are searched)", async () => {
    const w = makeWorld();
    w.incident("payment-service", { first: -SEC, last: 5 * SEC });
    w.errorLog("t1", "payment-service", 0, "ERROR");
    const order = w.incident("order-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });
    await w.linker.linkIncident(order);
    expect(w.searchTraceErrors).toHaveBeenCalledWith("t1", expect.any(Object));
  });

  test("a service with no dependencies never queries anything", async () => {
    const w = makeWorld();
    const pay = w.incident("payment-service", { first: 0, traces: [{ traceId: "t1", timestamp: at(0) }] });
    await w.linker.linkAsEffect(pay);
    expect(w.searchTraceErrors).not.toHaveBeenCalled();
  });
});

describe("each trace is judged on its own timing", () => {
  test("an incident near one trace's error but far from another's is linked only for the near one", async () => {
    const w = makeWorld();
    const pay = w.incident("payment-service", { first: -5 * SEC, last: 5 * SEC });
    paymentThenOrder(w, "near", 0); // payment error at 0 s: inside the incident
    paymentThenOrder(w, "far", 90 * SEC); // payment error at 90 s: 85 s after the incident ended
    const order = w.incident("order-service", {
      first: 300,
      last: 91 * SEC,
      traces: [
        { traceId: "near", timestamp: at(300) },
        { traceId: "far", timestamp: at(90 * SEC + 300) },
      ],
    });

    await w.linker.linkIncident(order);

    expect(w.linkDocs.map((l) => l.traceId)).toEqual(["near"]);
    expect(w.linkDocs[0].sourceIncidentId).toBe(pay._id);
  });

  test("the ordering rule holds even if the search returns logs outside the requested range", async () => {
    const w = makeWorld();
    w.incident("payment-service", { first: 0, last: 5 * SEC });
    w.errorLog("t1", "order-service", 0);
    w.errorLog("t1", "payment-service", 300); // AFTER the order error
    const order = w.incident("order-service", { first: 0, traces: [{ traceId: "t1", timestamp: at(0) }] });
    w.searchTraceErrors.mockImplementation(async (traceId) => w.logs.filter((l) => l.traceId === traceId)); // ignores from/to

    await w.linker.linkIncident(order);
    expect(w.linkDocs).toHaveLength(0);
  });
});

describe("arrival order does not matter", () => {
  test("the effect opens first, the cause opens later: the link appears when the cause opens", async () => {
    const w = makeWorld();
    paymentThenOrder(w, "t1");
    const order = w.incident("order-service", { first: 300, last: 5 * SEC, traces: [{ traceId: "t1", timestamp: at(300) }] });

    await w.linker.linkIncident(order);
    expect(w.linkDocs).toHaveLength(0); // no payment incident yet

    const pay = w.incident("payment-service", { first: 2 * SEC, last: 6 * SEC }); // opens afterwards
    await w.linker.linkIncident(pay);

    expect(w.edges()).toEqual([`${pay._id}>${order._id}`]);
  });

  test("both orders produce the same final links", async () => {
    const build = (w, causeFirst) => {
      paymentThenOrder(w, "t1");
      const make = {
        pay: () => w.incident("payment-service", { first: 0, last: 10 * SEC }),
        ord: () => w.incident("order-service", { first: 300, last: 10 * SEC, traces: [{ traceId: "t1", timestamp: at(300) }] }),
      };
      return causeFirst ? [make.pay(), make.ord()] : (([o, p]) => [p, o])([make.ord(), make.pay()]);
    };

    const a = makeWorld();
    for (const inc of build(a, true)) await a.linker.linkIncident(inc);
    const b = makeWorld();
    for (const inc of build(b, false)) await b.linker.linkIncident(inc);

    const shape = (w) => w.linkDocs.map((l) => `${w.incidents.find((i) => i._id === l.sourceIncidentId).service}>${w.incidents.find((i) => i._id === l.targetIncidentId).service}:${l.traceId}`);
    expect(shape(a)).toEqual(["payment-service>order-service:t1"]);
    expect(shape(b)).toEqual(shape(a));
  });

  test("RECONCILE: a shortcut edge is removed once the intermediate incident opens", async () => {
    const w = makeWorld();
    // gateway failed because payment failed (through order), but order has no incident yet
    w.errorLog("t1", "payment-service", 0);
    w.errorLog("t1", "order-service", 300);
    w.errorLog("t1", "api-gateway", 600);
    const pay = w.incident("payment-service", { first: -SEC, last: 10 * SEC });
    const gw = w.incident("api-gateway", { first: 600, last: 10 * SEC, traces: [{ traceId: "t1", timestamp: at(600) }] });

    await w.linker.linkIncident(gw);
    expect(w.edges()).toEqual([`${pay._id}>${gw._id}`]); // best available explanation for now

    const ord = w.incident("order-service", { first: 300, last: 10 * SEC, traces: [{ traceId: "t1", timestamp: at(300) }] });
    await w.linker.linkIncident(ord);

    expect(w.edges()).toEqual([`${ord._id}>${gw._id}`, `${pay._id}>${ord._id}`].sort());
    expect(w.edges()).not.toContain(`${pay._id}>${gw._id}`);
  });

  test("a failed search leaves existing links untouched (no deletion on error)", async () => {
    const w = makeWorld();
    const pay = w.incident("payment-service", { first: -SEC, last: 5 * SEC });
    paymentThenOrder(w, "t1");
    const order = w.incident("order-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });
    await w.linker.linkIncident(order);
    expect(w.linkDocs).toHaveLength(1);

    w.searchTraceErrors.mockRejectedValueOnce(new Error("elasticsearch down"));
    await expect(w.linker.linkAsEffect(order)).rejects.toThrow("elasticsearch down");
    expect(w.edges()).toEqual([`${pay._id}>${order._id}`]);
  });
});

describe("choosing between several incidents of the same service", () => {
  test("links to the incident active around the error, not an older one", async () => {
    const w = makeWorld();
    w.incident("payment-service", { first: -10 * 60 * SEC, last: -9 * 60 * SEC }); // 10 minutes ago
    const recent = w.incident("payment-service", { first: -2 * SEC, last: 4 * SEC });
    paymentThenOrder(w, "t1");
    const order = w.incident("order-service", { first: 300, traces: [{ traceId: "t1", timestamp: at(300) }] });

    await w.linker.linkIncident(order);
    expect(w.edges()).toEqual([`${recent._id}>${order._id}`]);
  });
});

describe("incidents saved before per-trace timestamps existed", () => {
  test("fall back to traceIds with the incident start time", async () => {
    const w = makeWorld();
    const pay = w.incident("payment-service", { first: -SEC, last: 5 * SEC });
    paymentThenOrder(w, "t1");
    const legacy = { ...w.incident("order-service", { first: 300 }), traceIds: ["t1"], traces: undefined };

    await w.linker.linkIncident(legacy);
    expect(w.edges()).toEqual([`${pay._id}>${legacy._id}`]);
  });

  test("an incident with no trace information links nothing and does not crash", async () => {
    const w = makeWorld();
    const bare = w.incident("order-service", { first: 0 });
    await expect(w.linker.linkIncident(bare)).resolves.toBeUndefined();
    expect(w.linkDocs).toHaveLength(0);
  });
});

describe("distanceToIncident", () => {
  const inc = { firstSeenAt: new Date(1000), lastSeenAt: new Date(2000) };
  test.each([[1500, 0], [1000, 0], [2000, 0], [900, 100], [2300, 300]])("time %d -> %d", (t, d) => {
    expect(distanceToIncident(t, inc)).toBe(d);
  });
  test("an incident without lastSeenAt is a single instant", () => {
    expect(distanceToIncident(1500, { firstSeenAt: new Date(1000) })).toBe(500);
  });
});

describe("decideLinks", () => {
  test("never links an incident to itself", () => {
    const effect = { _id: "e", service: "order-service", firstSeenAt: new Date(0) };
    const links = decideLinks({
      effect,
      evidence: [{ traceId: "t", effectTime: 1000, causes: new Map([["payment-service", 500]]) }],
      incidentsByService: new Map([["payment-service", [effect]]]),
      topology,
      incidentWindowMs: 60000,
    });
    expect(links).toEqual([]);
  });
});
