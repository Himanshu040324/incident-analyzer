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
