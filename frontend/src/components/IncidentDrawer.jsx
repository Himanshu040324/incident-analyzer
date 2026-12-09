import { useEffect, useState } from "react";
import axios from "axios";
import { API_URL, API_KEY } from "../config";
import RootCauseGraph from "./RootCauseGraph";
import MlConfidence from "./MlConfidence";

const SEVERITY_STYLES = {
  CRITICAL: {
    text: "text-error",
    background: "bg-error/10",
    border: "border-error/30",
  },
  ERROR: {
    text: "text-error",
    background: "bg-error/10",
    border: "border-error/30",
  },
  WARNING: {
    text: "text-warning",
    background: "bg-warning/10",
    border: "border-warning/30",
  },
  WARN: {
    text: "text-warning",
    background: "bg-warning/10",
    border: "border-warning/30",
  },
  INFO: {
    text: "text-info",
    background: "bg-info/10",
    border: "border-info/30",
  },
};

export default function IncidentDrawer({ incident, onClose, onStatusChange }) {
  const [detail, setDetail] = useState(null);
  const [showGraph, setShowGraph] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const [status, setStatus] = useState(incident?.status);
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState("");

  async function transition(action) {
    setActing(true);
    setActionError("");
    try {
      const res = await axios.patch(
        `${API_URL}/api/incidents/${incident._id}`,
        { action },
        { headers: { "x-api-key": API_KEY } },
      );
      setStatus(res.data.status);
      onStatusChange?.(incident._id, res.data.status);
    } catch (err) {
      setActionError(
        err.response?.status === 401
          ? "Not allowed: set VITE_API_KEY"
          : err.response?.status === 409
            ? "Status changed elsewhere; reopen the incident"
            : "Could not update the incident",
      );
    } finally {
      setActing(false);
    }
  }

  useEffect(() => {
    if (!incident?._id) return;

    // State is reset by the parent remounting this component (key = incident id)
    axios
      .get(`${API_URL}/api/incidents/${incident._id}`)
      .then((res) => {
        setDetail(res.data);
      })
      .catch((err) => {
        console.error("Failed to fetch incident details:", err);
        setDetailError(true);
      });
  }, [incident]);

  if (!incident) return null;

  const severity = SEVERITY_STYLES[incident.severity] || SEVERITY_STYLES.INFO;

  return (
    <div
      className="
        fixed
        inset-y-0
        right-0
        z-50
        flex
        w-full
        max-w-md
        flex-col
        border-l
        border-border
        bg-surface
        shadow-2xl
      "
    >
      {/* =====================================================
          Header
          ===================================================== */}
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-4">
        <div>
          <h2 className="text-sm font-semibold text-primary">
            {showGraph ? "Root Cause Analysis" : "Incident Details"}
          </h2>

          <p className="text-[11px] text-muted">
            {showGraph
              ? "Incident relationship graph"
              : "Production incident investigation"}
          </p>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close incident drawer"
          className="
            flex
            h-8
            w-8
            items-center
            justify-center
            rounded-md
            text-lg
            text-muted
            transition-colors
            hover:bg-surface-hover
            hover:text-primary
          "
        >
          ×
        </button>
      </div>

      {/* =====================================================
          Content
          ===================================================== */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!showGraph ? (
          <div className="p-4">
            {/* Severity */}
            <div
              className={`
                mb-4
                rounded-md
                border
                ${severity.border}
                ${severity.background}
                px-3
                py-2
              `}
            >
              <span
                className={`
                  text-xs
                  font-semibold
                  uppercase
                  tracking-wide
                  ${severity.text}
                `}
              >
                {incident.severity}
              </span>
            </div>

            {/* Status and lifecycle actions */}
            <div className="mb-4 flex items-center justify-between gap-3 text-xs">
              <span className="text-muted">
                Status: <strong className="text-secondary">{status || "open"}</strong>
              </span>
              {(status || "open") === "open" && (
                <button type="button" disabled={acting || !API_KEY} onClick={() => transition("acknowledge")} className="rounded-md border border-border px-3 py-1.5 font-medium text-primary hover:bg-surface-hover disabled:opacity-50">
                  Acknowledge
                </button>
              )}
              {status === "acknowledged" && (
                <button type="button" disabled={acting || !API_KEY} onClick={() => transition("resolve")} className="rounded-md border border-border px-3 py-1.5 font-medium text-primary hover:bg-surface-hover disabled:opacity-50">
                  Resolve
                </button>
              )}
            </div>
            {actionError && <p className="-mt-2 mb-3 text-[11px] text-error">{actionError}</p>}
            {detailError && <p className="mb-3 text-[11px] text-error" role="alert">Could not load full details; showing what the list had.</p>}

            {/* Main incident information */}
            <section className="mb-6">
              <p className="mb-1 text-xs font-medium text-muted">Service</p>

              <h3 className="text-base font-semibold text-primary">
                {incident.service}
              </h3>

              <p className="mt-2 text-sm leading-6 text-secondary">
                {incident.errorType}
              </p>
            </section>

            {/* Incident metadata */}
            <section className="border-t border-border-subtle pt-4">
              <h4 className="mb-3 text-xs font-semibold uppercase tracking-wide text-muted">
                Incident Details
              </h4>

              <div className="space-y-3">
                <DetailRow
                  label="First seen"
                  value={
                    incident.firstSeenAt
                      ? new Date(incident.firstSeenAt).toLocaleString()
                      : "—"
                  }
                />

                <DetailRow
                  label="Suppressed count"
                  value={detail?.suppressedCount ?? (detailError ? "unavailable" : "...")}
                />
              </div>
            </section>

            <MlConfidence incident={incident} detail={detail} />

            {/* Trace IDs */}
            <section className="mt-6 border-t border-border-subtle pt-4">
              <div className="mb-3 flex items-center justify-between">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Sample Trace IDs
                </h4>

                <span className="text-[11px] text-muted">
                  {incident.traceIds?.length || 0}
                </span>
              </div>

              {incident.traceIds?.length ? (
                <div className="space-y-1.5">
                  {incident.traceIds.map((id, index) => (
                    <div
                      key={`${id}-${index}`}
                      className="
                        overflow-hidden
                        rounded-md
                        border
                        border-border-subtle
                        bg-app
                        px-3
                        py-2
                        font-mono
                        text-[11px]
                        text-secondary
                      "
                    >
                      <span className="mr-2 text-muted">{index + 1}.</span>

                      {id}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted">No trace IDs available.</p>
              )}
            </section>

            {/* Root cause action */}
            <section className="mt-6 border-t border-border-subtle pt-4">
              <button
                type="button"
                onClick={() => setShowGraph(true)}
                className="
                  flex
                  w-full
                  items-center
                  justify-between
                  rounded-md
                  border
                  border-border
                  bg-surface
                  px-3
                  py-2.5
                  text-left
                  text-sm
                  font-medium
                  text-primary
                  transition-colors
                  hover:bg-surface-hover
                "
              >
                <span>View Root Cause Graph</span>

                <span className="text-muted">→</span>
              </button>
            </section>
          </div>
        ) : (
          <div className="flex min-h-full flex-col">
            {/* Graph toolbar */}
            <div className="shrink-0 border-b border-border-subtle px-4 py-3">
              <button
                type="button"
                onClick={() => setShowGraph(false)}
                className="
                  text-xs
                  font-medium
                  text-secondary
                  transition-colors
                  hover:text-primary
                "
              >
                ← Back to incident
              </button>
            </div>

            {/* Root cause graph */}
            <div className="min-h-0 flex-1 p-3">
              <RootCauseGraph incidentId={incident._id} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function DetailRow({ label, value }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="shrink-0 text-xs text-muted">{label}</span>

      <span className="text-right text-xs text-secondary">{value}</span>
    </div>
  );
}
