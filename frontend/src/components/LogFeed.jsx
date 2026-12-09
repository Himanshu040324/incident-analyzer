import { useEffect, useRef, useState } from "react";
import { socket, useSocketConnected } from "../socket";

const LEVEL_STYLES = {
  ERROR: "text-error",
  CRITICAL: "text-error",
  WARN: "text-warning",
  INFO: "text-muted",
};

export default function LogFeed() {
  const [logs, setLogs] = useState([]);
  const connected = useSocketConnected();
  const feedRef = useRef(null);

  useEffect(() => {
    // The API sends logs in batches (at most one every ~250 ms)
    const handler = (batch) => {
      setLogs((prev) => [...prev, ...batch].slice(-200));
    };

    socket.on("new-logs", handler);

    return () => socket.off("new-logs", handler);
  }, []);

  useEffect(() => {
    feedRef.current?.scrollTo({
      top: feedRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [logs]);

  return (
    <div className="flex min-h-0 h-full flex-col overflow-hidden bg-log">
      {/* Log header */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border-subtle px-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-primary">Live Logs</span>

          <span className="text-[11px] text-muted">{logs.length}</span>
        </div>

        <div className="flex items-center gap-2 text-[11px] text-muted">
          <span className="relative flex h-1.5 w-1.5">
            {connected && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success opacity-40" />}
            <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${connected ? "bg-success" : "bg-error"}`} />
          </span>
          {connected ? "Live" : "Paused"}
        </div>
      </div>

      {/* Log stream */}
      <div
        ref={feedRef}
        className="
          min-h-0
          flex-1
          overflow-y-auto
          px-3
          py-2
          font-mono
          text-xs
          leading-6
        "
      >
        {logs.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-muted">
            Waiting for logs...
          </div>
        ) : (
          logs.map((log, i) => {
            const levelClass = LEVEL_STYLES[log.level] || "text-log-text";

            return (
              <div
                key={i}
                className="
  group
  flex
  min-w-0
  gap-2
  whitespace-nowrap
  rounded
  px-1
  py-0.5
  transition-colors
  hover:bg-surface-hover
"
              >
                {/* Timestamp */}
                <span className="shrink-0 text-muted">
                  [{new Date(log.timestamp).toLocaleTimeString()}]
                </span>

                {/* Service */}
                <span className="w-32 shrink-0 truncate text-secondary">
                  {log.service}
                </span>

                {/* Level */}
                <span className={`w-16 shrink-0 font-semibold ${levelClass}`}>
                  {log.level}
                </span>

                {/* Message */}
                <span className="min-w-0 truncate text-log-text">
                  {log.message}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
