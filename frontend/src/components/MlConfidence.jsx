import { useState } from "react";
import axios from "axios";
import { API_URL, API_KEY } from "../config";

const FEATURE_LABELS = {
  err_30: "errors in last 30 s",
  err_60: "errors in last 60 s",
  err_300: "errors in last 5 min",
  err_rate_30: "error share of traffic (30 s)",
  err_rate_60: "error share of traffic (60 s)",
  err_rate_300: "error share of traffic (5 min)",
  rate_change_60: "change vs previous minute",
  rate_vs_base: "rate vs this service's usual",
  base_rate_per_min: "usual errors per minute",
  sys_err_services_60: "services erroring at once",
  sys_err_share_60: "share of all errors",
  trace_err_services: "services failing in this trace",
  trace_err_count: "errors in this trace",
  msg_count_300: "same message, last 5 min",
  msg_share_300: "share that is this message",
  distinct_msgs_300: "distinct messages, 5 min",
  secs_since_msg: "seconds since this message",
  crit_frac_60: "share that is CRITICAL",
  level_critical: "this log is CRITICAL",
};

const label = (f) => FEATURE_LABELS[f] || f.replaceAll("_", " ");

// Why the ML detector flagged the incident, plus the analyst's "false alarm" verdict.
export default function MlConfidence({ incident, detail }) {
  const ml = detail?.ml ?? incident.ml;
  const [feedback, setFeedback] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const verdict = (feedback ?? detail?.feedback ?? incident.feedback)?.verdict;

  async function send(v) {
    setSaving(true);
    setError("");
    try {
      const res = await axios.post(
        `${API_URL}/api/incidents/${incident._id}/feedback`,
        { verdict: v },
        { headers: { "x-api-key": API_KEY } },
      );
      setFeedback(res.data.feedback);
    } catch (err) {
      setError(err.response?.status === 401 ? "Not allowed: set VITE_API_KEY" : "Could not save feedback");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="mt-6 border-t border-border-subtle pt-4">
      <h4 className="mb-3 text-xs font-semibold uppercase tracking-wide text-muted">ML confidence</h4>

      {ml ? (
        <div>
          <div className="mb-1 flex items-baseline justify-between">
            <span className="text-lg font-semibold text-primary">{Math.round(ml.probability * 100)}%</span>
            <span className="text-[11px] text-muted">
              model {ml.modelVersion} · flags at {Math.round(ml.threshold * 100)}%
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded bg-app" role="img" aria-label={`ML probability ${Math.round(ml.probability * 100)} percent`}>
            <div className="h-full bg-warning" style={{ width: `${Math.min(100, ml.probability * 100)}%` }} />
          </div>

          {ml.topFeatures?.length > 0 && (
            <ul className="mt-3 space-y-1.5">
              {ml.topFeatures.map((f) => (
                <li key={f.feature} className="flex items-start justify-between gap-3 text-xs">
                  <span className="text-secondary">{label(f.feature)}</span>
                  <span className="shrink-0 text-right text-muted">
                    {f.value} <span className="opacity-70">(usually {f.normal})</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <p className="text-xs text-muted">Flagged by the threshold rule; the model did not score it.</p>
      )}

      <div className="mt-4">
        {verdict ? (
          <p className="text-xs text-secondary">
            Marked as <strong>{verdict === "false_alarm" ? "a false alarm" : "a real incident"}</strong>.{" "}
            <button type="button" className="underline" disabled={saving} onClick={() => send(verdict === "false_alarm" ? "confirmed" : "false_alarm")}>
              Change
            </button>
          </p>
        ) : (
          <div className="flex gap-2">
            <button type="button" disabled={saving || !API_KEY} onClick={() => send("false_alarm")} className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-primary hover:bg-surface-hover disabled:opacity-50">
              False alarm
            </button>
            <button type="button" disabled={saving || !API_KEY} onClick={() => send("confirmed")} className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-primary hover:bg-surface-hover disabled:opacity-50">
              Real incident
            </button>
          </div>
        )}
        {!API_KEY && !verdict && <p className="mt-2 text-[11px] text-muted">Set VITE_API_KEY (same value as the backend API_KEY) to record feedback.</p>}
        {error && <p className="mt-2 text-[11px] text-error">{error}</p>}
      </div>
    </section>
  );
}
