const fs = require("fs");
const path = require("path");
const { createTopology } = require("../src/topology");

const chain = createTopology({
  services: {
    gateway: { dependsOn: ["order"] },
    order: { dependsOn: ["payment"] },
    payment: { dependsOn: [] },
    auth: {},
  },
});

describe("createTopology", () => {
  test("the real topology.json is valid", () => {
    const file = path.resolve(__dirname, "../../topology.json");
    const t = createTopology(JSON.parse(fs.readFileSync(file, "utf8")));
    expect(t.services).toContain("api-gateway");
    expect(t.dependenciesOf("api-gateway").has("payment-service")).toBe(true);
  });

  test("direct dependencies", () => {
    expect(chain.directDependenciesOf("gateway")).toEqual(["order"]);
    expect(chain.directDependenciesOf("payment")).toEqual([]);
  });

  test("dependenciesOf is transitive", () => {
    expect([...chain.dependenciesOf("gateway")].sort()).toEqual(["order", "payment"]);
  });

  test("dependentsOf is transitive and points the other way", () => {
    expect([...chain.dependentsOf("payment")].sort()).toEqual(["gateway", "order"]);
    expect(chain.dependentsOf("gateway").size).toBe(0);
  });

  test("a service is never its own dependency", () => {
    for (const s of chain.services) expect(chain.dependenciesOf(s).has(s)).toBe(false);
  });

  test("unrelated services have no relationship", () => {
    expect(chain.dependenciesOf("auth").size).toBe(0);
    expect(chain.dependentsOf("auth").size).toBe(0);
  });

  test("unknown services have no dependencies instead of throwing", () => {
    expect(chain.dependenciesOf("mystery").size).toBe(0);
    expect(chain.has("mystery")).toBe(false);
  });

  test("diamond: shared dependency appears once", () => {
    const t = createTopology({ services: { a: { dependsOn: ["b", "c"] }, b: { dependsOn: ["d"] }, c: { dependsOn: ["d"] }, d: {} } });
    expect([...t.dependenciesOf("a")].sort()).toEqual(["b", "c", "d"]);
    expect([...t.dependentsOf("d")].sort()).toEqual(["a", "b", "c"]);
  });

  test("depthOf is the distance to the nearest leaf layer", () => {
    expect(chain.depthOf("payment")).toBe(0);
    expect(chain.depthOf("order")).toBe(1);
    expect(chain.depthOf("gateway")).toBe(2);
  });

  test.each([
    ["a missing services object", {}],
    ["services as an array", { services: [] }],
    ["dependsOn that is not an array", { services: { a: { dependsOn: "b" } } }],
  ])("rejects %s", (_l, def) => {
    expect(() => createTopology(def)).toThrow();
  });

  test("rejects a dependency on an unknown service", () => {
    expect(() => createTopology({ services: { a: { dependsOn: ["ghost"] } } })).toThrow(/unknown service "ghost"/);
  });

  test("rejects a service that depends on itself", () => {
    expect(() => createTopology({ services: { a: { dependsOn: ["a"] } } })).toThrow(/itself/);
  });

  test("rejects a dependency cycle and names it", () => {
    const def = { services: { a: { dependsOn: ["b"] }, b: { dependsOn: ["c"] }, c: { dependsOn: ["a"] } } };
    expect(() => createTopology(def)).toThrow(/cycle a -> b -> c -> a/);
  });
});
