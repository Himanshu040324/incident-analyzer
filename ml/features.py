"""Streaming feature extraction for the incident classifier.

The decision unit is one ERROR/CRITICAL log: "is THIS error part of a real incident?"
Features describe the stream as it was when that error arrived, using ONLY the past, so the
same computation can run live (from Redis windows) and offline. Labels are the row's own
label from the dataset, so the "window with mixed labels" question never comes up: a window
is only ever used as input, never as a target.

Windows are inclusive of their boundary, like the detector's window counter: an entry exactly
`w` ms old still counts.
"""
from __future__ import annotations

import json
import re
import zlib
from bisect import bisect_left, bisect_right
from collections import defaultdict

# Schema 2 appends the cold-start features below; every schema-1 feature is unchanged, so a
# schema-1 model still scores correctly with this code (it just reads fewer columns).
SCHEMA_VERSION = 2
SUPPORTED_SCHEMAS = (1, 2)

WINDOWS_S = (30, 60, 300)
SHORT_WINDOWS_S = (5, 10)  # schema 2: react within seconds, need no history
HISTORY_CAP_S = 300  # schema 2: "how long have we watched this service", capped (see history_s)
BASELINE_S = 1800
MSG_CAP_S = 3600
TEXT_BUCKETS = 32

LEVELS_ERROR = ("ERROR", "CRITICAL")

NUMERIC_FEATURES = (
    ["level_critical"]
    + [f"err_{w}" for w in WINDOWS_S]
    + [f"err_rate_{w}" for w in WINDOWS_S]
    + [f"warn_to_err_{w}" for w in WINDOWS_S]
    + [
        "err_prev_60",
        "rate_change_60",
        "sys_err_services_60",
        "sys_err_share_60",
        "trace_err_services",
        "trace_err_count",
        "distinct_msgs_300",
        "msg_count_300",
        "msg_share_300",
        "secs_since_msg",
        "crit_frac_60",
        "base_rate_per_min",
        "rate_vs_base",
    ]
)
# Schema 2. Appended, never interleaved, so schema-1 column positions stay put.
COLD_START_FEATURES = [f"err_{w}" for w in SHORT_WINDOWS_S] + [f"err_rate_{w}" for w in SHORT_WINDOWS_S] + ["history_s"]
NUMERIC_FEATURES_V1 = list(NUMERIC_FEATURES)
NUMERIC_FEATURES = NUMERIC_FEATURES + COLD_START_FEATURES
TEXT_FEATURES = ["is_cascade_msg"] + [f"tok_{i}" for i in range(TEXT_BUCKETS)]
ALL_FEATURES = NUMERIC_FEATURES + TEXT_FEATURES

_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_IP = re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b")
_HEX = re.compile(r"\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b")
_NUM = re.compile(r"\d+(?:\.\d+)?")
_WS = re.compile(r"\s+")


def normalize_message(message) -> str:
    """Same rules as backend/src/fingerprint.js normalizeMessage."""
    s = "" if message is None else str(message).lower()
    s = _UUID.sub("<uuid>", s)
    s = _IP.sub("<ip>", s)
    s = _HEX.sub("<id>", s)
    s = _NUM.sub("<n>", s)
    return _WS.sub(" ", s).strip()


def _tokens(norm: str):
    return re.findall(r"[a-z<>]+", norm)


def text_features(norm: str) -> dict:
    """Hashed bag of words, L1-normalised. crc32 so it is stable across runs and languages."""
    out = {f"tok_{i}": 0.0 for i in range(TEXT_BUCKETS)}
    toks = _tokens(norm)
    for t in toks:
        out[f"tok_{zlib.crc32(t.encode()) % TEXT_BUCKETS}"] += 1.0 / len(toks)
    out["is_cascade_msg"] = 1.0 if norm.startswith("upstream ") else 0.0
    return out


class _Series:
    """Event times (ms, non-decreasing) with O(log n) window counts."""

    __slots__ = ("t",)

    def __init__(self):
        self.t: list[int] = []

    def add(self, t: int):
        self.t.append(t)

    def drop_before(self, t: int):
        del self.t[: bisect_left(self.t, t)]

    def count(self, lo: int, hi: int) -> int:
        """Events with lo <= t <= hi."""
        return bisect_right(self.t, hi) - bisect_left(self.t, lo)

    def last_before(self, t: int):
        """Latest event strictly before t, or None."""
        i = bisect_left(self.t, t)
        return self.t[i - 1] if i else None


class FeatureExtractor:
    """Feed logs in time order with update(); each ERROR/CRITICAL returns its feature dict.

    One instance per scenario/stream: it keeps per-service history.
    """

    def __init__(self):
        self.err = defaultdict(_Series)
        self.warn = defaultdict(_Series)
        self.total = defaultdict(_Series)
        self.crit = defaultdict(_Series)
        self.msg = defaultdict(_Series)  # (service, normalized message) -> error times
        self.msg_times = defaultdict(list)  # service -> error times, parallel to msg_names
        self.msg_names = defaultdict(list)  # service -> normalized message of each error
        self.first_seen = {}  # service -> first log time
        self.all_err = _Series()  # system-wide errors
        self.err_by_service_time = defaultdict(list)  # service -> error times (for distinct services)
        self.trace_errors = defaultdict(list)  # traceId -> [(t, service)]

    def update(self, log: dict):
        """Returns a dict of features for an error log, else None."""
        service = log["service"]
        level = log["level"]
        t = int(round(_parse_ms(log["timestamp"])))

        self.first_seen.setdefault(service, t)
        self.total[service].add(t)
        if level == "WARN":
            self.warn[service].add(t)
        if level not in LEVELS_ERROR:
            return None

        norm = normalize_message(log.get("message"))
        self.err[service].add(t)
        self.all_err.add(t)
        if level == "CRITICAL":
            self.crit[service].add(t)
        self.msg[(service, norm)].add(t)
        self.msg_times[service].append(t)
        self.msg_names[service].append(norm)
        self.err_by_service_time[service].append(t)
        trace = log.get("traceId")
        if trace:
            self.trace_errors[trace].append((t, service))

        return self._features(service, level, norm, t, trace)

    def prune(self, now: int):
        """Forget history no feature can still see, so a long-running service doesn't grow forever.

        Every feature looks back at most MSG_CAP_S (BASELINE_S is shorter), and a message last
        seen earlier than that is reported as MSG_CAP_S anyway, so this never changes a value.
        """
        cutoff = now - MSG_CAP_S * 1000
        for group in (self.err, self.warn, self.total, self.crit, self.msg):
            for key in list(group):
                group[key].drop_before(cutoff)
                if not group[key].t:
                    del group[key]
        self.all_err.drop_before(cutoff)
        for service in list(self.msg_times):
            times = self.msg_times[service]
            i = bisect_left(times, cutoff)
            del times[:i]
            del self.msg_names[service][:i]
            del self.err_by_service_time[service][: bisect_left(self.err_by_service_time[service], cutoff)]
            if not times:
                del self.msg_times[service], self.msg_names[service], self.err_by_service_time[service]
        for trace in list(self.trace_errors):
            if self.trace_errors[trace][-1][0] < cutoff:
                del self.trace_errors[trace]

    def _features(self, service, level, norm, t, trace) -> dict:
        f = {"level_critical": 1.0 if level == "CRITICAL" else 0.0}

        for w in WINDOWS_S:
            lo = t - w * 1000
            err = self.err[service].count(lo, t)
            warn = self.warn[service].count(lo, t)
            total = self.total[service].count(lo, t)
            f[f"err_{w}"] = float(err)
            f[f"err_rate_{w}"] = err / total if total else 0.0
            f[f"warn_to_err_{w}"] = warn / err if err else 0.0

        prev = self.err[service].count(t - 120_000, t - 60_001)
        f["err_prev_60"] = float(prev)
        f["rate_change_60"] = (f["err_60"] - prev) / (prev + 1)

        # system-wide, last 60 s
        lo60 = t - 60_000
        sys_err = self.all_err.count(lo60, t)
        f["sys_err_services_60"] = float(
            sum(1 for s, times in self.err_by_service_time.items() if bisect_right(times, t) - bisect_left(times, lo60) > 0)
        )
        f["sys_err_share_60"] = f["err_60"] / sys_err if sys_err else 0.0

        # same trace, so far
        in_trace = self.trace_errors.get(trace, []) if trace else []
        f["trace_err_count"] = float(len(in_trace)) if in_trace else 1.0
        f["trace_err_services"] = float(len({s for _, s in in_trace})) if in_trace else 1.0

        # message mix in this service over 5 min
        lo300 = t - 300_000
        start = bisect_left(self.msg_times[service], lo300)
        f["distinct_msgs_300"] = float(len(set(self.msg_names[service][start:])))
        same = self.msg[(service, norm)].count(lo300, t)
        f["msg_count_300"] = float(same)
        f["msg_share_300"] = same / f["err_300"] if f["err_300"] else 0.0
        last = self.msg[(service, norm)].last_before(t)
        f["secs_since_msg"] = float(MSG_CAP_S if last is None else min((t - last) / 1000, MSG_CAP_S))

        crit60 = self.crit[service].count(lo60, t)
        f["crit_frac_60"] = crit60 / f["err_60"] if f["err_60"] else 0.0

        # how unusual is the last minute compared with this service's own history?
        history_s = min((t - self.first_seen[service]) / 1000, BASELINE_S)
        hist_err = self.err[service].count(t - BASELINE_S * 1000, t)
        base = hist_err / max(history_s / 60, 1.0)
        f["base_rate_per_min"] = base
        f["rate_vs_base"] = f["err_60"] / (base + 0.5)

        # schema 2: absolute short windows, meaningful from the first second
        for w in SHORT_WINDOWS_S:
            lo = t - w * 1000
            err = self.err[service].count(lo, t)
            total = self.total[service].count(lo, t)
            f[f"err_{w}"] = float(err)
            f[f"err_rate_{w}"] = err / total if total else 0.0
        # Seconds this service has been watched. Capped: training scenarios last minutes, a live
        # service runs for days; beyond the cap the value only means "warm", so it stays in range.
        f["history_s"] = float(min((t - self.first_seen[service]) / 1000, HISTORY_CAP_S))

        f.update(text_features(norm))
        return f


def _parse_ms(ts: str) -> float:
    # "2026-01-01T00:00:01.234Z" -> epoch ms, no external dependency, exact to the millisecond
    from datetime import datetime, timezone

    return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(timezone.utc).timestamp() * 1000


def iter_scenario_rows(lines):
    """Yield (log, features) for every labeled error in a JSONL stream.

    The stream is grouped by scenarioId (as dataset.js writes it); the extractor is reset at
    each scenario boundary so no history leaks between scenarios.
    """
    extractor = None
    current = None
    for line in lines:
        log = json.loads(line)
        if log["scenarioId"] != current:
            current = log["scenarioId"]
            extractor = FeatureExtractor()
        feats = extractor.update(log)
        if feats is not None:
            yield log, feats
