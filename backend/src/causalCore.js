// Topology-aware incident linking. All I/O is injected (wired in causalLinker.js).
//
// An edge `cause -> effect` is created only when ALL of these hold:
//   1. the effect's service really depends on the cause's service (topology)
//   2. in at least one shared trace, the dependency logged an error BEFORE the
//      effect's service did (and within traceWindowMs)
//   3. the cause incident was active around that error (within incidentWindowMs)
//   4. no closer cause explains it: if A -> B -> C and both A's and B's incidents
//      qualify for C, only B -> C is kept (A -> B covers the rest)
//
// This is correlation with a plausible direction, not proof of causation.
// See docs/root-cause.md (Phase 5b) for the limits.

const ts = (v) => (v instanceof Date ? v.getTime() : Date.parse(v));
const endOf = (incident) => ts(incident.lastSeenAt ?? incident.firstSeenAt);

// How far apart in time is a point from an incident's active interval? 0 if inside it.
function distanceToIncident(time, incident) {
  const start = ts(incident.firstSeenAt);
  const end = endOf(incident);
  if (time < start) return start - time;
  if (time > end) return time - end;
  return 0;
}

// Pure decision step. Given evidence and candidate cause incidents, return the links to keep.
//   effect:    the incident being explained
//   evidence:  Array<{ traceId, effectTime, causes: Map<service, errorTime> }>
//   incidentsByService: Map<service, incident[]>
function decideLinks({ effect, evidence, incidentsByService, topology, incidentWindowMs }) {
  const links = [];

  for (const trace of evidence) {
    const candidates = [];

    for (const [service, errorTime] of trace.causes) {
      const covering = (incidentsByService.get(service) ?? [])
        .filter((i) => String(i._id) !== String(effect._id))
        .map((incident) => ({ incident, distance: distanceToIncident(errorTime, incident) }))
        .filter((c) => c.distance <= incidentWindowMs) // rejects stale / unrelated incidents
        .sort((a, b) => a.distance - b.distance || ts(a.incident.firstSeenAt) - ts(b.incident.firstSeenAt));

      if (covering.length > 0) candidates.push({ service, incident: covering[0].incident, errorTime });
    }

    // Transitive reduction: drop D if another candidate M depends on D (D -> M -> effect).
    const kept = candidates.filter(
      (c) => !candidates.some((m) => m.service !== c.service && topology.dependenciesOf(m.service).has(c.service)),
    );

    for (const c of kept) {
      links.push({
        sourceIncidentId: c.incident._id,
        targetIncidentId: effect._id,
        traceId: trace.traceId,
        delayMs: trace.effectTime - c.errorTime,
      });
    }
  }
  return links;
}

const linkKey = (source, trace) => `${String(source)}|${trace}`;

function createCausalLinker({ topology, searchTraceErrors, findIncidents, links, config, logger }) {
  const { traceWindowMs, incidentWindowMs } = config;

  // An incident's traces carry the time of its own error in each trace.
  // Incidents saved before that was recorded fall back to the incident start.
  function tracesOf(incident) {
    if (incident.traces?.length) {
      return incident.traces
        .filter((t) => t?.traceId)
        .map((t) => ({ traceId: t.traceId, time: ts(t.timestamp ?? incident.firstSeenAt) }));
    }
    return (incident.traceIds || []).filter(Boolean).map((traceId) => ({ traceId, time: ts(incident.firstSeenAt) }));
  }

  // Find and reconcile every cause of `effect`. Idempotent: running it again produces the same links.
  async function linkAsEffect(effect) {
    const deps = topology.dependenciesOf(effect.service);
    if (deps.size === 0) return { created: 0, removed: 0 };

    // 1. evidence: in each trace, the earliest error of each dependency that came before ours
    const evidence = [];
    for (const { traceId, time: effectTime } of tracesOf(effect)) {
      const errors = await searchTraceErrors(traceId, { from: effectTime - traceWindowMs, to: effectTime });
      const causes = new Map();
      for (const err of errors) {
        const t = ts(err.timestamp);
        if (!deps.has(err.service) || !(t < effectTime)) continue;
        if (!causes.has(err.service) || t < causes.get(err.service)) causes.set(err.service, t);
      }
      if (causes.size > 0) evidence.push({ traceId, effectTime, causes });
    }

    // 2. candidate cause incidents, fetched once per dependency service
    const incidentsByService = new Map();
    const needed = new Set(evidence.flatMap((e) => [...e.causes.keys()]));
    for (const service of needed) {
      const times = evidence.filter((e) => e.causes.has(service)).map((e) => e.causes.get(service));
      incidentsByService.set(
        service,
        await findIncidents({
          services: [service],
          from: Math.min(...times) - incidentWindowMs,
          to: Math.max(...times) + incidentWindowMs,
          excludeId: effect._id,
        }),
      );
    }

    // 3. decide, then reconcile with what is stored (add missing, remove stale)
    const desired = decideLinks({ effect, evidence, incidentsByService, topology, incidentWindowMs });
    const desiredKeys = new Set(desired.map((l) => linkKey(l.sourceIncidentId, l.traceId)));

    const existing = await links.listByTarget(effect._id);
    const stale = existing.filter((l) => !desiredKeys.has(linkKey(l.sourceIncidentId, l.traceId)));

    for (const link of desired) await links.upsert(link);
    if (stale.length > 0) await links.deleteMany(stale.map((l) => l._id));

    logger.debug(
      { incident: String(effect._id), service: effect.service, created: desired.length, removed: stale.length },
      "causal: linked as effect",
    );
    return { created: desired.length, removed: stale.length };
  }

  // Link a newly opened incident in BOTH directions, so the result doesn't depend on
  // which incident happened to open first.
  async function linkIncident(incident) {
    await linkAsEffect(incident);

    const dependents = topology.dependentsOf(incident.service);
    if (dependents.size === 0) return;

    const effects = await findIncidents({
      services: [...dependents],
      from: ts(incident.firstSeenAt) - incidentWindowMs,
      to: endOf(incident) + incidentWindowMs,
      excludeId: incident._id,
    });
    for (const effect of effects) await linkAsEffect(effect);
  }

  return { linkIncident, linkAsEffect };
}

module.exports = { createCausalLinker, decideLinks, distanceToIncident };
