// Root-cause graph assembly and candidate ranking. Pure: all I/O is injected.
// Algorithm, assumptions and limits: docs/root-cause.md

const WEIGHTS = { coverage: 0.4, depth: 0.3, earliest: 0.3 };
const DEFAULT_MAX_NODES = 50;
// A link must be backed by at least this share of the effect incident's sampled traces
// to count as "caused by". One coincidental trace should not blame a whole incident.
const MIN_LINK_SUPPORT = 0.5;

const time = (v) => (v instanceof Date ? v.getTime() : Date.parse(v));
const round = (n) => Math.round(n * 1000) / 1000;

// Walk the links around `startId`, in both directions (breadth-first).
// Cycle-safe (a node is expanded once) and bounded (at most maxNodes incidents).
//   loadLinks(id) -> [{ sourceIncidentId, targetIncidentId, traceId, delayMs }]
async function collectGraph({ startId, loadLinks, maxNodes = DEFAULT_MAX_NODES }) {
  const visited = new Set([String(startId)]);
  const queue = [startId];
  const edges = [];
  const edgeKeys = new Set();
  let truncated = false;

  for (let head = 0; head < queue.length; head++) {
    for (const link of await loadLinks(queue[head])) {
      const ends = [link.sourceIncidentId, link.targetIncidentId];

      for (const end of ends) {
        const id = String(end);
        if (visited.has(id)) continue;
        if (visited.size >= maxNodes) {
          truncated = true;
          continue;
        }
        visited.add(id);
        queue.push(end);
      }

      // keep only edges whose two ends made it into the (possibly capped) graph
      if (!ends.every((end) => visited.has(String(end)))) continue;
      const key = `${link.sourceIncidentId}|${link.targetIncidentId}|${link.traceId}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push(link);
      }
    }
  }

  return { ids: [...visited], edges, truncated };
}

// Score every possible root. A candidate is an incident nothing else is blamed for
// (no incoming edge); if every incident has one (a cycle), all of them compete.
//   nodes: [{ id, service, firstSeenAt, sampledTraces }]   edges: [{ source, target, traceId }]
// Links backed by fewer than MIN_LINK_SUPPORT of the effect's sampled traces are treated
// as coincidence: they stay on the graph but neither disqualify nor credit a candidate
// (unless nothing else is left).
// Signals, each 0..1:
//   coverage  share of the graph's traces this incident's downstream links explain
//   depth     how far down the dependency chain its service sits, relative to the other
//             incidents in the graph (the one that calls the least of them = 1)
//   earliest  how early it opened within the graph (first = 1)
// score = weighted sum; confidence = this candidate's share of all candidates' scores,
// so a lone candidate reads 1.0 and two equally good ones read 0.5 each.
function rankCandidates({ nodes, edges, topology }) {
  if (nodes.length === 0 || edges.length === 0) return [];

  const sampled = new Map(nodes.map((n) => [n.id, Math.max(n.sampledTraces || 0, 1)]));
  const pairs = new Map();
  for (const e of edges) {
    const key = `${e.source}|${e.target}`;
    const p = pairs.get(key) ?? { source: e.source, target: e.target, traces: new Set() };
    p.traces.add(e.traceId);
    pairs.set(key, p);
  }
  const allPairs = [...pairs.values()];
  const strongPairs = allPairs.filter((p) => p.traces.size / sampled.get(p.target) >= MIN_LINK_SUPPORT);
  const weakOnly = strongPairs.length === 0;
  const used = weakOnly ? allPairs : strongPairs;

  const outgoing = new Map(nodes.map((n) => [n.id, []]));
  const hasIncoming = new Set();
  for (const p of used) {
    outgoing.get(p.source)?.push(p);
    hasIncoming.add(p.target);
  }

  const roots = nodes.filter((n) => !hasIncoming.has(n.id));
  const candidates = roots.length > 0 ? roots : nodes;

  const totalTraces = new Set(used.flatMap((p) => [...p.traces])).size;
  const starts = nodes.map((n) => time(n.firstSeenAt));
  const earliestStart = Math.min(...starts);
  const span = Math.max(...starts) - earliestStart;
  const depths = nodes.map((n) => topology.depthOf(n.service));
  const minDepth = Math.min(...depths);
  const maxDepth = Math.max(...depths);

  // everything reachable downstream of a node (iterative, cycle-safe)
  function downstream(id) {
    const seen = new Set([id]);
    const traces = new Set();
    const stack = [id];
    while (stack.length) {
      for (const e of outgoing.get(stack.pop()) ?? []) {
        for (const t of e.traces) traces.add(t);
        if (!seen.has(e.target)) {
          seen.add(e.target);
          stack.push(e.target);
        }
      }
    }
    seen.delete(id);
    return { incidents: seen.size, traces: traces.size };
  }

  const scored = candidates.map((n) => {
    const reach = downstream(n.id);
    const depth = topology.depthOf(n.service);
    const earlinessMs = time(n.firstSeenAt) - earliestStart;

    const signals = {
      coverage: totalTraces > 0 ? reach.traces / totalTraces : 0,
      depth: maxDepth > minDepth ? 1 - (depth - minDepth) / (maxDepth - minDepth) : 1,
      earliest: span > 0 ? 1 - earlinessMs / span : 1,
    };
    const score =
      WEIGHTS.coverage * signals.coverage + WEIGHTS.depth * signals.depth + WEIGHTS.earliest * signals.earliest;

    const reasons = [];
    reasons.push(
      `Linked downstream to ${reach.incidents} of ${nodes.length - 1} other incident(s), ` +
        `covering ${reach.traces} of ${totalTraces} trace(s)`,
    );
    reasons.push(
      depth === 0
        ? `${n.service} calls no other service, so there is nothing deeper to blame`
        : depth === minDepth
          ? `${n.service} is the deepest dependency among these incidents`
          : `${n.service} calls services that are also in this group (${depth - minDepth} level(s) higher up)`,
    );
    reasons.push(
      earlinessMs === 0
        ? "Opened first in this group"
        : `Opened ${(earlinessMs / 1000).toFixed(1)} s after the first incident in this group`,
    );
    if (weakOnly) reasons.push("Every link is backed by fewer than half of its incident's sampled traces: weak evidence");
    if (roots.length === 0) reasons.push("Every incident here has an incoming link (cycle); ranked on the signals only");

    return { incidentId: n.id, service: n.service, score, signals, reasons };
  });

  const total = scored.reduce((sum, c) => sum + c.score, 0);
  return scored
    .map((c) => ({
      incidentId: c.incidentId,
      service: c.service,
      score: round(c.score),
      confidence: round(total > 0 ? c.score / total : 1 / scored.length),
      signals: { coverage: round(c.signals.coverage), depth: round(c.signals.depth), earliest: round(c.signals.earliest) },
      reasons: c.reasons,
    }))
    .sort((a, b) => b.score - a.score || a.incidentId.localeCompare(b.incidentId));
}

// Full graph for one incident: nodes, edges, ranked root candidates.
//   loadIncidents(ids) -> incident docs
async function buildIncidentGraph({ startId, loadLinks, loadIncidents, topology, maxNodes }) {
  const { ids, edges, truncated } = await collectGraph({ startId, loadLinks, maxNodes });
  const docs = await loadIncidents(ids);
  docs.sort((a, b) => time(a.firstSeenAt) - time(b.firstSeenAt));

  const nodes = docs.map((n) => ({
    id: String(n._id),
    service: n.service,
    errorType: n.errorType,
    severity: n.severity,
    status: n.status,
    count: n.count,
    firstSeenAt: n.firstSeenAt,
    sampledTraces: (n.traces?.length || n.traceIds?.length) ?? 0,
  }));
  const plainEdges = edges.map((e) => ({
    source: String(e.sourceIncidentId),
    target: String(e.targetIncidentId),
    traceId: e.traceId,
    delayMs: e.delayMs,
  }));

  const rootCandidates = rankCandidates({ nodes, edges: plainEdges, topology });

  // One drawn edge per cause -> effect pair; `traces` says how many traces support it.
  const pairs = new Map();
  for (const e of plainEdges) {
    const key = `${e.source}|${e.target}`;
    const p = pairs.get(key) ?? { source: e.source, target: e.target, traceId: e.traceId, traces: 0, delaySum: 0 };
    p.traces += 1;
    p.delaySum += e.delayMs ?? 0;
    pairs.set(key, p);
  }
  const sampledOf = new Map(nodes.map((n) => [n.id, Math.max(n.sampledTraces, 1)]));
  const drawnEdges = [...pairs.values()].map(({ delaySum, ...p }) => ({
    ...p,
    delayMs: Math.round(delaySum / p.traces),
    support: round(Math.min(p.traces / sampledOf.get(p.target), 1)),
  }));

  return {
    nodes,
    edges: drawnEdges,
    rootId: rootCandidates[0]?.incidentId ?? String(startId),
    rootCandidates,
    truncated,
  };
}

module.exports = { MIN_LINK_SUPPORT, collectGraph, rankCandidates, buildIncidentGraph, WEIGHTS, DEFAULT_MAX_NODES };
