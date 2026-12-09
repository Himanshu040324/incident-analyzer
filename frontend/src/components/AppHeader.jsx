import { useSocketConnected } from "../socket";

export default function AppHeader() {
  const connected = useSocketConnected();
  return (
    <header className="h-14 shrink-0 border-b border-border bg-surface">
      <div className="flex h-full items-center justify-between px-5">
        {/* Brand */}
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-surface-hover text-accent">
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 2v20" />
              <path d="M2 12h20" />
              <path d="M5 5l14 14" />
              <path d="M19 5L5 19" />
            </svg>
          </div>

          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold tracking-tight text-primary">
              Production Incident Analyzer
            </h1>

            <p className="hidden text-[11px] text-muted sm:block">
              Real-time production monitoring
            </p>
          </div>
        </div>

        {/* Connection status */}
        <div className="flex items-center gap-2 text-xs text-secondary" role="status">
          <span className="relative flex h-2 w-2">
            {connected && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success opacity-40" />}
            <span className={`relative inline-flex h-2 w-2 rounded-full ${connected ? "bg-success" : "bg-error"}`} />
          </span>

          <span className="hidden sm:inline">
            {connected ? "Connected" : "Disconnected"}
          </span>
        </div>
      </div>
    </header>
  );
}