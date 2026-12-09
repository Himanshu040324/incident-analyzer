import { useEffect, useState } from "react";
import axios from "axios";
import { API_URL } from "../config";
import { socket } from "../socket";

const SEVERITY_STYLES = {
  CRITICAL: {
    text: "text-error",
    border: "border-l-error",
    background: "bg-error/5",
  },
  ERROR: {
    text: "text-error",
    border: "border-l-error",
    background: "bg-error/5",
  },
  WARNING: {
    text: "text-warning",
    border: "border-l-warning",
    background: "bg-warning/5",
  },
  WARN: {
    text: "text-warning",
    border: "border-l-warning",
    background: "bg-warning/5",
  },
  INFO: {
    text: "text-info",
    border: "border-l-info",
    background: "bg-info/5",
  },
};

export default function IncidentsPanel({ onSelect, hiddenIds }) {
  const [all, setIncidents] = useState([]);
  const incidents = hiddenIds?.size ? all.filter((inc) => !hiddenIds.has(inc._id)) : all;
  const [state, setState] = useState("loading"); // loading | ready | error
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    axios
      .get(`${API_URL}/api/incidents`)
      .then((res) => {
        if (cancelled) return;
        setIncidents(res.data);
        setState("ready");
      })
      .catch((err) => {
        console.error("Failed to fetch incidents:", err);
        if (!cancelled) setState("error");
      });

    const handler = (incident) => {
      setIncidents((prev) => [incident, ...prev]);
    };

    socket.on("new-incident", handler);

    return () => {
      cancelled = true;
      socket.off("new-incident", handler);
    };
  }, [attempt]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Incident count */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border-subtle px-3">
        <span className="text-xs font-medium text-primary">
          Active Incidents
        </span>

        <span className="text-xs text-muted">{incidents.length}</span>
      </div>

      {/* Incident list */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {state === "loading" ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted" role="status">
            Loading incidents…
          </div>
        ) : state === "error" && incidents.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-error" role="alert">
            Could not load incidents.
            <button
              type="button"
              onClick={() => {
                setState("loading");
                setAttempt((n) => n + 1);
              }}
              className="rounded-md border border-border px-3 py-1 text-primary hover:bg-surface-hover"
            >
              Retry
            </button>
          </div>
        ) : incidents.length === 0 ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted">
            No active incidents
          </div>
        ) : (
          <div>
            {incidents.map((inc) => {
              const severity =
                SEVERITY_STYLES[inc.severity] || SEVERITY_STYLES.INFO;

              return (
                <button
                  key={inc.fingerprint || inc._id}
                  type="button"
                  onClick={() => onSelect(inc)}
                  className={`
                    group
                    block
                    w-full
                    border-b
                    border-border-subtle
                    border-l-2
                    ${severity.border}
                    ${severity.background}
                    px-3
                    py-3
                    text-left
                    transition-colors
                    hover:bg-surface-hover
                    focus:outline-none
                    focus:bg-surface-hover
                  `}
                >
                  {/* Service + severity */}
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate text-xs font-semibold text-primary">
                      {inc.service}
                    </span>

                    <span
                      className={`
                        shrink-0
                        text-[10px]
                        font-medium
                        uppercase
                        tracking-wide
                        ${severity.text}
                      `}
                    >
                      {inc.severity}
                    </span>
                  </div>

                  {/* Error message */}
                  <div className="mt-1 truncate text-xs text-secondary">
                    {inc.errorType}
                  </div>

                  {/* Timestamp */}
                  <div className="mt-1 text-[11px] text-muted">
                    {new Date(
                      inc.firstSeenAt || inc.timestamp,
                    ).toLocaleTimeString()}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
