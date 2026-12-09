#!/usr/bin/env bash
# End-to-end smoke test of the Docker stack: does "one command" really work?
#
#   docker compose up -d --build --wait     # start everything (CI does this on a fresh runner)
#   (cd simulator && npm ci)                # the simulator runs on the host
#   bash scripts/compose-smoke.sh
#
# Checks: /readyz sees Mongo, Redis, Elasticsearch and Kafka; the dashboard and the ML service
# answer; then the simulator breaks payment-service and the test waits for its error logs to be
# searchable and for an incident to open. The root-cause guess is printed, not asserted: a
# ranking miss is a quality question (docs/root-cause.md), not a "does it run" failure.
# Needs bash, curl and node. Exits non-zero on the first failed check.
set -euo pipefail

API=${API:-http://localhost:4000}
UI=${UI:-http://localhost:8080}
ML=${ML:-http://localhost:8100}
ROOT_DIR=$(cd "$(dirname "$0")/.." && pwd)
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*" >&2; exit 1; }
# json <expression on `j`> : evaluates against the JSON on stdin, prints the result
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const r=($1);console.log(typeof r==='object'?JSON.stringify(r):r)})"; }
# retry <seconds> <command...> : until the command succeeds or time runs out
retry() {
  local until=$((SECONDS + $1)); shift
  until "$@"; do
    [ $SECONDS -ge $until ] && return 1
    sleep 3
  done
}

ready() { [ "$(curl -sf "$API/readyz" | json 'j.status')" = "ready" ]; }
retry 120 ready || fail "/readyz did not report ready: $(curl -s "$API/readyz")"
pass "/readyz: $(curl -sf "$API/readyz" | json 'j.dependencies')"

curl -sf "$UI" | grep -q '<div id="root"' || fail "dashboard at $UI did not serve the app"
pass "dashboard serves the app"

ml=$(curl -sf "$ML/healthz") || fail "ML service at $ML did not answer"
[ "$(echo "$ml" | json 'typeof j.warmupMs')" = "number" ] || fail "ML service is not warmed up: $ml"
[ "$(echo "$ml" | json 'j.nativeThreads')" = "1" ] || fail "ML service runs native libraries multi-threaded (plan item 33): $ml"
[ "$(echo "$ml" | json 'j.gcFrozen > 1000')" = "true" ] || fail "ML service did not freeze its start-up objects out of the garbage collector (plan item 33): $ml"
pass "ML service: $(echo "$ml" | json '`model ${j.modelVersion}, schema ${j.featureSchemaVersion}, warm-up ${j.warmupMs} ms`')"

start=$(node -e 'console.log(new Date().toISOString())')
echo "...   breaking payment-service for 30 s (simulator, host -> Kafka on localhost:9092)"
(cd "$ROOT_DIR/simulator" && timeout 45 node index.js --chaos-root=payment-service --chaos-after=5 --chaos-duration=30 --interval-ms=200 >/dev/null 2>&1) || true

indexed() { [ "$(curl -sf "$API/api/logs?service=payment-service&level=ERROR&from=$start&size=1" | json 'j.total')" -gt 0 ]; }
retry 60 indexed || fail "no payment-service ERROR logs searchable since $start"
pass "payment-service errors indexed: $(curl -sf "$API/api/logs?service=payment-service&level=ERROR&from=$start&size=1" | json 'j.total') since the outage began"

# opened OR updated since the outage began: an incident still open from earlier absorbs a new
# burst of the same error as a recurrence (lastSeenAt), by design, instead of opening a second one
incidents() { curl -sf "$API/api/incidents?status=all&limit=100" | json "j.filter(x => x.createdAt >= '$start' || (x.lastSeenAt || '') >= '$start')"; }
opened() { [ "$(incidents | json 'j.filter(x => x.service === "payment-service").length')" -gt 0 ]; }
retry 60 opened || fail "no payment-service incident opened or updated since $start (got: $(incidents | json 'j.map(x => x.service)'))"
pass "incidents opened or updated: $(incidents | json 'j.map(x => x.service).join(", ")')"

# informational: what the graph of the most downstream incident ranks first (links appear a few seconds later)
sleep 10
pick=$(incidents | json '(j.find(x => x.service === "api-gateway") || j.find(x => x.service === "order-service") || j[0])._id')
guess=$(curl -sf "$API/api/incidents/$pick/graph" | json 'j.rootCandidates && j.rootCandidates[0] ? `${j.rootCandidates[0].service} (confidence ${j.rootCandidates[0].confidence})` : "no linked graph yet"') || guess="graph not available"
echo "INFO  root-cause guess for the outage: $guess (expected payment-service; not asserted)"
echo "smoke test passed"
