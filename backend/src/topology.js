// Service dependency graph. Pure: no I/O.
//
// Input shape (see /topology.json):
//   { services: { "order-service": { dependsOn: ["payment-service"] }, ... } }
//
// "A dependsOn B" means A calls B. If B fails, A fails because of it, so B's
// incident is a possible CAUSE of A's incident.

function createTopology(definition) {
  const services = definition?.services;
  if (!services || typeof services !== "object" || Array.isArray(services)) {
    throw new Error('topology must have a "services" object');
  }

  const direct = new Map();
  for (const [name, spec] of Object.entries(services)) {
    const deps = spec?.dependsOn ?? [];
    if (!Array.isArray(deps)) throw new Error(`topology: "${name}".dependsOn must be an array`);
    direct.set(name, [...new Set(deps)]);
  }

  for (const [name, deps] of direct) {
    for (const dep of deps) {
      if (!direct.has(dep)) throw new Error(`topology: "${name}" depends on unknown service "${dep}"`);
      if (dep === name) throw new Error(`topology: "${name}" depends on itself`);
    }
  }

  // Reject cycles: causality needs a direction.
  const state = new Map(); // name -> 1 visiting, 2 done
  function visit(name, trail) {
    if (state.get(name) === 2) return;
    if (state.get(name) === 1) throw new Error(`topology: dependency cycle ${[...trail, name].join(" -> ")}`);
    state.set(name, 1);
    for (const dep of direct.get(name)) visit(dep, [...trail, name]);
    state.set(name, 2);
  }
  for (const name of direct.keys()) visit(name, []);

  const dependents = new Map([...direct.keys()].map((n) => [n, []]));
  for (const [name, deps] of direct) for (const dep of deps) dependents.get(dep).push(name);

  function closure(start, edges) {
    const seen = new Set();
    const stack = [...(edges.get(start) ?? [])];
    while (stack.length) {
      const n = stack.pop();
      if (seen.has(n)) continue;
      seen.add(n);
      stack.push(...edges.get(n));
    }
    return seen;
  }

  const depCache = new Map();
  const dependentCache = new Map();

  return {
    services: [...direct.keys()],
    has: (name) => direct.has(name),
    directDependenciesOf: (name) => [...(direct.get(name) ?? [])],
    // Everything `name` calls, directly or indirectly.
    dependenciesOf(name) {
      if (!depCache.has(name)) depCache.set(name, closure(name, direct));
      return depCache.get(name);
    },
    // Everything that calls `name`, directly or indirectly.
    dependentsOf(name) {
      if (!dependentCache.has(name)) dependentCache.set(name, closure(name, dependents));
      return dependentCache.get(name);
    },
    // Distance to the nearest leaf: 0 for a service that calls nothing.
    depthOf(name) {
      const deps = direct.get(name) ?? [];
      return deps.length === 0 ? 0 : 1 + Math.max(...deps.map((d) => this.depthOf(d)));
    },
  };
}

module.exports = { createTopology };
