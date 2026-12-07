"""How long after an outage starts does the model flag it, compared with the threshold rule?

    python detection_delay.py

Synthetic probe: one service handles healthy traffic for a warm-up, then every request fails for
40 s. Reports the seconds until the first flagged error. The rule (more than 5 errors in 60 s)
flags the 6th error. This is the number the per-row metrics in docs/ml-evaluation.md hide.
"""
import sys
import warnings
from datetime import datetime, timedelta, timezone
from pathlib import Path

warnings.filterwarnings("ignore")
sys.path.insert(0, str(Path(__file__).parent))
from serving.scorer import Scorer  # noqa: E402

T0 = datetime(2026, 6, 1, tzinfo=timezone.utc)


def log(t, level, msg, trace):
    ts = (T0 + timedelta(seconds=t)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    return {"service": "payment-service", "level": level, "message": msg, "traceId": trace, "timestamp": ts}


def probe(warmup_s, step_s):
    scorer = Scorer.load(Path(__file__).parent / "models")
    logs = [log(i * step_s, "INFO", "Payment processed", f"a{i}") for i in range(int(warmup_s / step_s))]
    logs += [log(warmup_s + i * step_s, "ERROR", "DB connection timeout after 30s", f"b{i}") for i in range(int(40 / step_s))]
    errors = [p for p in scorer.observe(logs) if p]
    first = next((i for i, p in enumerate(errors) if p["label"]), None)
    return (None if first is None else round(first * step_s, 1)), round(5 * step_s, 1)  # rule: 6th error


print(f"{'warm-up':>10} {'requests/s':>11} {'model flags after':>18} {'rule flags after':>17}")
for warm in (60, 300, 600):
    for step in (1.0, 0.15):
        m, r = probe(warm, step)
        print(f"{warm:>8} s {1 / step:>11.1f} {('never' if m is None else f'{m} s'):>18} {r:>15} s")
