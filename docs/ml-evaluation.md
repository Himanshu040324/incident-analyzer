# ML incident classifier: evaluation (Phase 7b/7c)

**Question:** when an ERROR/CRITICAL log arrives, is it part of a real incident or ordinary error noise?
**Headline:** on held-out synthetic scenarios the model gets precision 0.92 and recall 0.99, against 0.51 / 0.99
for today's rule and 0.91 / 0.64 for the best-tuned single-threshold rule. **That is a result about
the simulator, not about production.** Read [Honest limits](#honest-limits) before quoting it.

Code: `ml/` (`features.py`, `baseline.py`, `metrics.py`, `train.py`). Data: [dataset.md](dataset.md).
Reproduce: `cd simulator && node dataset.js --out=../ml/data`, then in `ml/`:
`python build_features.py && python train.py --extras` (about 9 minutes; the model search dominates).

## Setup

- **Unit of prediction:** one ERROR/CRITICAL log. Its label is its own label from the dataset
  (origin of the error). Windows are only ever inputs, so a window that holds both kinds of rows is not
  a labeling problem: each row is scored on what was visible *when it arrived*.
- **Causal features only.** Everything is computed from logs up to and including the current one
  (`ml/tests` checks that appending future logs never changes an earlier row). 23 numeric features:
  error counts, error rate and WARN-to-ERROR ratio over 30 s / 60 s / 5 min, rate of change vs the previous
  minute, how many services are failing system-wide, how many services failed in this trace so far,
  message mix (distinct messages, share of this message, seconds since it was last seen), CRITICAL
  fraction, and the service's own history (`rate_vs_base` = last minute vs its average rate over up to 30 min).
  Optional text features (hashed bag of words, cascade flag) were tested and **not** used.
- **Splits:** by scenario (112 train / 40 validation / 40 test). Everything is chosen on validation:
  the model, its hyper-parameters, the feature set and the threshold. The test split is scored once.
- **Operating point:** the highest-recall threshold whose precision on validation is at least 0.90.
  For paging, false alarms cost trust, so precision is the constraint and recall is what we maximise.
- **Models tried:** logistic regression (3 settings) and gradient boosting (4 settings), each with and
  without text features: 14 candidates. Selected: `HistGradientBoosting`, depth 5, 100 iterations,
  numeric features only (validation PR-AUC 0.992; the text variant was no better, so the simpler
  set won by the rule "prefer numeric when within 0.005").

## Results on the held-out test split (17,077 rows, 43% incident)

| Method | Precision | Recall | F1 | Notes |
|--------|-----------|--------|----|-------|
| Flag everything | 0.434 | 1.000 | 0.605 | prevalence |
| **Current rule** (> 5 errors / 60 s / service) | 0.514 | 0.993 | 0.677 | what the detector does today |
| **Tuned rule** (> 40 errors / 30 s, tuned on validation) | 0.907 | 0.642 | 0.752 | best single-threshold rule |
| **Model**, precision target 0.90 | **0.917** | **0.992** | **0.953** | threshold 0.094 |
| Model, best-F1 threshold | 0.972 | 0.977 | 0.975 | |

PR-AUC (area under the precision-recall curve): model **0.993**; the rule's own signal (`err_60` used as a
score) 0.844. So the model is not just a better threshold: it ranks rows better. Confusion matrix at the
operating point: 7,342 true positives, 665 false positives, 62 false negatives, 9,008 true negatives.

### By scenario type (test, at the operating point)

| Type | Rows | Incident rows | Flagged | False alarms | Missed |
|------|------|---------------|---------|--------------|--------|
| outage_cascade | 3,491 | 2,639 | 2,675 | 63 | 27 |
| single_service_failure | 1,951 | 1,293 | 1,328 | 45 | 10 |
| slow_burn | 1,956 | 1,235 | 1,322 | 93 | 6 |
| incident_amid_noise | 4,483 | 2,237 | 2,359 | 141 | 19 |
| deploy_spike (noise) | 799 | 0 | 118 | 118 | n/a |
| self_resolving_burst (noise) | 661 | 0 | 118 | 118 | n/a |
| quiet (noise) | 771 | 0 | 47 | 47 | n/a |
| noisy_service (noise) | 2,965 | 0 | 40 | 40 | n/a |

The weakest noise types are the short ones (`deploy_spike`, `self_resolving_burst`): their first errors
look just like the start of an outage. That is inherent: a burst cannot be told from an incident until
it has lasted a little. Noisy services, the case a fixed threshold gets most wrong, are handled well
because the model compares against the service's own history.

## What drives it

Permutation importance on validation (drop in PR-AUC): `rate_vs_base` 0.285, `secs_since_msg` 0.042,
`err_rate_30` 0.021, `msg_share_300` 0.008, `trace_err_services` 0.006. The model mostly asks
"is this service erroring far above its own normal rate, with a repeating message?".

### Does any feature group carry it alone? (retrained without each; test split)

| Removed | PR-AUC | Precision | Recall |
|---------|--------|-----------|--------|
| nothing | 0.992 | 0.917 | 0.991 |
| trace features | 0.990 | 0.910 | 0.991 |
| message mix | 0.984 | 0.918 | 0.982 |
| own history | 0.992 | 0.917 | 0.987 |
| system-wide | 0.993 | 0.918 | 0.991 |
| rate of change | 0.994 | 0.918 | 0.992 |
| *added:* message-text features | 0.993 | 0.921 | 0.991 |

No single group is load-bearing and the text features add nothing, so the "deploy wording" shortcut
([dataset.md](dataset.md) limitation) is not what the model learned. The signal is spread over several
redundant features, which is typical when the classes are far apart.

## Does it generalise?

- **Unseen scenario type.** Retrained without one incident type, tested on that type (recall at the
  validation threshold; same model trained with it in brackets): outage_cascade 0.973 (0.988),
  single_service_failure 0.988 (0.992), slow_burn 0.973 (0.996), **incident_amid_noise 0.932 (0.992)**.
  It copes with failure shapes it never saw, but loses most on the hardest one.
- **New generator seed.** A fresh dataset (seed 2, 77,638 rows, every scenario unseen) at the same
  threshold: precision 0.889, recall 0.989, PR-AUC 0.990 (current rule: 0.455 / 0.991). Precision is a
  point under the 0.90 target, which is the size of drift to expect even from the same generator.

## Errors, examples

False positives (score > 0.99) are almost all errors inside an active incident that the dataset labels
`noise` because their own origin was background noise, but which arrive in the middle of a failing
service's burst (for example an ordinary retry error from the very service that is failing, or a cascade
message that happened to start from a harmless error). A burst detector cannot, and arguably should not, separate those:
in production they would be part of the same page. This inflates the false-positive count relative to what an
on-call engineer would call a false alarm. False negatives (score < 0.01) are all `outage_cascade` errors in
the first seconds of the outage, when the window has barely begun to fill (`err_60` of 4 to 13).

## Honest limits

- **Synthetic labels and a simple world.** Real incidents sit at 10 to 100 times the background error rate in this
  simulator, and noise never overlaps them much, so the problem is easier than production. 0.99 PR-AUC means "the
  simulator's classes are separable with these features", not "this will catch 99% of your incidents".
- **Row labels punish unavoidable ambiguity** (above): at an incident's start and for stray errors during it.
  A page-level metric (did we page before the incident was 60 s old? how many pages per scenario?) is the better
  product measure and is not computed yet.
- **Small held-out splits** (40 scenarios, 5 per type): per-type rows are indicative, not precise. There are no
  confidence intervals.
- **One generator.** Seed 2 shares the generator's habits. Nothing here says how it behaves on logs from a
  real system, a different traffic level, or different services.
- **No concept drift handling;** retraining is manual and the threshold is fixed per model version.
- **Gradient boosting has no ONNX/Node path wired yet.** Serving (FastAPI or ONNX) is Phase 7d, and the Node
  feature code must reproduce `features.py` exactly; the message normaliser already has a shared golden test.
- **Rate-based features need warm-up:** the first minutes of a service's history have no baseline.

## v2: time to first flag (Chunk 16a, 2026-12-09)

**Question:** the live shadow run showed v1 pages an outage 7–35 s after the rule ([ml-serving.md](ml-serving.md)).
Can retraining make the model page about as fast as the rule while keeping its precision?
**Answer: partly. v2 is much better than v1 and pages far less often for nothing, but it misses the bar
set before training, so `model-v1` stays the served model.** This section is the record of that attempt.

### What a pager sees: the new measures (`ml/ttff.py`)

Per-row precision and recall count every row of a burst, so a model that flags an outage 30 s late still
scores 0.99 recall. `ttff.py` measures what an on-call engineer experiences instead:

- **TTFF** (time to first flag): per incident scenario, seconds from its first real error to the first
  *flagged* incident row; never flagged = missed (counts as infinite in the p95).
- **False-page rate:** share of noise-only scenarios (bursts, deploys, noisy services, quiet) with at
  least one flagged row. In `ml` mode one flagged row opens an incident, so each of those is a real page.
- **Synthetic grid:** one service, healthy traffic for a warm-up of 0 / 10 / 60 / 300 s, then 100% or 30%
  of its requests fail for 40 s, at 1 / 7 / 20 requests/s (24 cells, median of 5 seeds each).
  0 s warm-up is a service, or an ML process, that has just started.

Measured on v1 this showed what the row metrics hid: on the grid **v1 never flags 16 of 24 cells**
(every cold start, and nearly every 30% failure); on its own test split it already **pages for 100% of
noise scenarios** (row precision 0.92 hides 2–42 stray flags per scenario). The rule pages 100% too.

### What changed for v2

| Change | Why | Where |
|---|---|---|
| Request interval drawn log-uniformly from 50–800 ms per scenario (v1: 300–800 ms) | Live traffic reaches ~20 requests/s; v1 never saw it | `dataset.js --interval-ms=50-800` |
| 30% of scenarios (incident *and* noise) start their event within 30 s of the first log | Cold starts; noise too, or "cold" would become a label shortcut | `--cold-start-share=0.3` |
| Background ERROR/WARN rate scaled 0–1 per scenario (v1: always 5% / 15%) | v1 had never seen a quiet system where one service starts failing; the probe showed that context, not the error rate, held its score down | `--noise-scale=0-1` |
| 1–3 distinct messages for every injected event | v1's data gave "one message type" only to noise bursts | `--message-variety` |
| 5 new features: errors and error share over 5 s and 10 s, seconds of history (capped at 300) | Signals that need no history | `features.py`, schema 2 |
| Incident rows in the first 15 s of an incident weighted 5× | They decide when the page goes out | `train.py --early-weight 5` |
| Model and threshold chosen on validation by **p95 TTFF**, subject to row precision ≥ 0.85 and false-page rate ≤ ½ the rule's | Optimise what matters, under the precision constraint | `train.py --select ttff` |

All generator options are off by default and draw no extra random numbers, so `node dataset.js` still
produces v1's dataset byte for byte (checked by hash and by a test). Schema-2 features are appended;
the 23 schema-1 columns are identical to before (0.0 difference on all three splits), and the scorer
accepts both schemas, so v1 is served unchanged. Parity through the HTTP path: v2 on its 80 test
scenarios (57,520 rows), max difference 0.00005, 0 decisions changed.

Reproduce (about 25 minutes, most of it `--extras`):
`node simulator/dataset.js --seed=1 --per-type=48 --interval-ms=50-800 --cold-start-share=0.3 --noise-scale=0-1 --message-variety --out=ml/data_v2`,
then in `ml/`: `python build_features.py --data data_v2 --out data_v2 && python train.py --version v2 --data data_v2 --select ttff --min-precision 0.85 --early-weight 5 --extras`.
Results: `ml/reports/results-v2.json`; v1 on the same data: `ml/reports/ttff-v1-on-data_v2.json`.

### Results (v2 test split: 40 incident and 40 noise scenarios)

| | v1 | **v2** | Rule (`err_60 > 5`) |
|---|---|---|---|
| TTFF median | 1.5 s | **0.9 s** | 0.5 s |
| TTFF p95 | 63.3 s | **59.9 s** | 29.6 s |
| Incidents never flagged | 2 / 40 | **0 / 40** | 0 / 40 |
| False-page rate | 78% | **45%** | 92.5% |
| Row precision / recall | 0.92 / 0.83 | **0.98 / 0.97** | 0.54 / 0.99 |
| Grid: median TTFF / cells never flagged | never / 16 of 24 | **4.0 s / 11 of 24** | 1.6 s / 0 of 24 |
| Fresh seed 2 (80+80 scenarios): TTFF median / p95 / false pages | – | 2.0 s / 60.2 s / 67% | 0.0 s / 5.3 s / 100% |

By type (v2 test, median / p95 TTFF): outage cascade 0.5 / 1.5 s, incident amid noise 0.7 / 2.8 s, single-service
failure 1.6 / 13.1 s, **slow burn 46 / 175 s** (rule: 0.0 / 45.7 s, because in a noisy system the rule is
already firing when the slow burn begins; that is not detection, it is the 92.5% false-page rate).

On the grid v2 pages within 0.5–4 s whenever enough errors arrive (7–20 requests/s, or warm history),
against 0.2–3 s for the rule. It never pages a service that fails at **1 request/s** within the 40 s window,
warm or cold. The rule needs 4–7 s for those (100% failing) and 21–32 s (30% failing).

### Against the bar fixed before training

| Criterion | Result | Met |
|---|---|---|
| TTFF median ≤ rule + 3 s (test; grid) | 0.9 vs 0.5 s; 4.0 vs 1.6 s | yes; yes |
| TTFF p95 ≤ 10 s (test; grid) | 59.9 s; never | **no; no** (the rule fails this too: 29.6 s; 26.2 s) |
| False-page rate ≤ ½ the rule's | 45% vs 92.5% (test); 67% vs 100% (fresh seed) | test yes, **fresh seed no** |
| Row precision ≥ 0.85 | 0.98 | yes |

**Not met.** As agreed, `model-v1` stays the served model (`MODEL_VERSION=v1`, detector
`ML_FEATURE_SCHEMA_VERSION=1`) and `DETECTOR_MODE` stays `rule`.

### Why it fell short, as far as the evidence shows

1. **Low-rate failures look like noise for the first 40 s.** One error a second from one service is
   inside the range the data labels as a noisy service (0.3–1.2 errors/s). Only time separates them.
   The rule pages them because it pages almost everything.
2. **Slow burns are slow by construction:** they start at 0.05 errors/s. Every candidate's validation
   p95 (40–58 s) was set by the two or three slowest slow burns.
3. **The selection metric was a poor proxy.** Because p95 was dominated by slow burns, selection
   ignored low-rate services. The first v2 iteration (half the data, 20 validation scenarios per class)
   happened to score better on the grid (2 cells never flagged, median 1.9 s; its own, smaller test
   split gave p95 35 s and 65% false pages, not comparable with the table above). It was not brought
   back after seeing those numbers, because that would be choosing on the test set. Three rounds were run in total (the plan allowed the first plus two).
4. **One flagged row is one page.** Most of v2's false pages are 1–2 isolated flags in an otherwise
   quiet scenario. A detector that pages on two flags within a few seconds would remove most of them. That is a
   detector policy change, not in this chunk's scope.

What would likely work next (not done): select on the grid and per-type TTFF together rather than one p95;
or the hybrid the plan mentions, where the rule pages at once and the model only suppresses or confirms
(v2's 0.98 row precision suits that role far better than paging on its own).

## Hybrid detection, offline (Chunk H1, 2026-12-10): no-go

**Question** (plan section 7): can the rule page at once and the model only decide whether to *wait*, for at most H
seconds, keeping the rule's speed and cutting its false pages by at least 40%? **Answer: no, not in this simulator.**
As the frozen plan says, no detector code was written (H2 and H3 are not done) and `DETECTOR_MODE` stays `rule`.

**What was simulated** (`ml/ttff.py` `Hybrid`, 11 tests in `ml/tests/test_hybrid.py`): per service, in time order.
When the rule fires: page if the model has no answer (fail open) or scores ≥ τ; otherwise hold, and page at the first
later error that scores ≥ τ or that comes H or more seconds after the hold began. A row where the rule does not fire
ends the burst (a hold ends without a page). τ from 14 values plus each model's own threshold, H from
{10, 15, 20, 30, 45, 60} s, models v1 and v2: 180 settings, chosen on the **validation** split only, then the test
split, the grid and the fresh seed scored once (`python hybrid_eval.py`, report `ml/reports/hybrid-h1.json`).

**Chosen on validation:** v2, τ = 0.3, H = 10 s (the only kind of setting that kept B1; lowest false pages among them).

| | Rule | v2 alone | **Hybrid** | Bar |
|---|---|---|---|---|
| Test: TTFF median / p95 | 0.5 / 29.6 s | 0.9 / 59.9 s | **0.5 / 30.8 s** | B1 ≤ 1.5 / 34.6 s: met |
| Test: outages never paged | 0 / 40 | 0 / 40 | **0 / 40** | B1: met |
| Test: false-page rate | 92.5% | 45% | **92.5%** | B2 ≤ 55.5%: **not met** |
| Fresh seed 2: false-page rate | 100% | 67% | **100%** | B2 ≤ 60%: **not met** |
| Grid: median / p95 / cells never paged | 1.6 / 26.2 s / 0 | 4.0 s / never / 11 | **3.0 / 33.4 s / 1** | B1 ≤ 2.6 / 31.2 s / 0: **not met** |

**Not met, and not close.** Ignoring the speed bar entirely, the best of all 180 settings on validation still paged
for 88% of harmless scenarios (rule: 100%). Why, as far as the data shows:

1. **The escalation cap undoes the hold.** In this simulator harmless noise keeps the rule firing for longer than
   60 s (noisy services, background errors across the whole system). Any H short enough to keep pages fast is shorter
   than those bursts, so the hold expires and the hybrid pages anyway (test: 308 escalations against 92 bursts that
   ended during a hold). The model alone pages for 45% because it never escalates; that is also why it is slow.
   The weakness was named in the plan ("a service that is *always* noisy ... still pages"); it turned out to be most
   of the noise, not a corner case.
2. **The worst-case delay is not H when the rule flickers.** At 1 request/s a burst dips under the threshold between
   errors; each dip ends the hold, the next error starts a new one, so it never reaches H. On the grid a cold service
   failing 30% of 1 request/s was never paged (rule: 32 s). The guarantee needs the hold to survive short gaps, which
   would make the false-page problem above worse.

So in this data the trade-off is direct: pages are fast only when the cap is short, and a short cap pages for nearly
all noise. Doing better would need a detector whose own threshold is not crossed by routine noise (grouping by error
type, item 8's other half, or a per-service baseline), not a model gating the current rule. Everything here is
synthetic data; live behaviour was not measured because the offline gate failed first.
