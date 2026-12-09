import { useState } from "react";
import LogFeed from "./components/LogFeed";
import SearchFilters from "./components/SearchFilters";
import IncidentsPanel from "./components/IncidentsPanel";
import IncidentDrawer from "./components/IncidentDrawer";
import AppHeader from "./components/AppHeader";

export default function App() {
  const [searchResults, setSearchResults] = useState(null);
  const [selectedIncident, setSelectedIncident] = useState(null);
  // incidents acknowledged/resolved in this session leave the "Active Incidents" list at once
  const [notOpen, setNotOpen] = useState(() => new Set());
  const onStatusChange = (id, status) => {
    if (status !== "open") setNotOpen((prev) => new Set(prev).add(id));
  };

  return (
    <div className="flex h-screen max-h-screen min-h-0 flex-col overflow-hidden bg-app">
      {/* Header */}
      <AppHeader />

      {/* Main dashboard */}
      <main className="min-h-0 flex-1 overflow-hidden p-4">
        <div
          className="
            grid
            h-full
            min-h-0
            grid-cols-1
            gap-4
            lg:grid-cols-[minmax(0,1.55fr)_minmax(320px,0.8fr)]
          "
        >
          {/* =====================================================
              Logs Panel
              ===================================================== */}
          <section
            className="
              flex
              min-h-0
              min-w-0
              flex-col
              overflow-hidden
              rounded-lg
              border
              border-border
              bg-surface
            "
          >
            {/* Search */}
            <div className="shrink-0 border-b border-border p-3">
              <SearchFilters onResults={setSearchResults} />
            </div>

            {/* Log Feed */}
            <div
              className={
                searchResults
                  ? "min-h-0 flex-3 overflow-hidden"
                  : "min-h-0 flex-1 overflow-hidden"
              }
            >
              <LogFeed />
            </div>

            {/* Search Results */}
            {searchResults && (
              <div
                className="flex
                      min-h-0
                      flex-2
                      max-h-80
                      shrink-0
                      flex-col
                      border-t
                      border-border
                      bg-app
                    "
              >
                <div
                  className="
                    flex
                    h-9
                    shrink-0
                    items-center
                    justify-between
                    border-b
                    border-border-subtle
                    px-3
                  "
                >
                  <span className="text-xs font-medium text-primary">
                    Search Results
                  </span>

                  <span className="text-xs text-muted">
                    {searchResults.length}
                  </span>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto p-2">
                  <div className="space-y-1">
                    {searchResults.map((log, i) => (
                      <div
                        key={i}
                        className="
                          flex
                          min-w-0
                          items-center
                          gap-2
                          rounded
                          px-2
                          py-1.5
                          text-xs
                          hover:bg-surface-hover
                        "
                      >
                        <span className="shrink-0 font-medium text-secondary">
                          {log.service}
                        </span>

                        <span className="shrink-0 text-disabled">—</span>

                        <span className="min-w-0 truncate text-primary">
                          {log.message}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* =====================================================
              Incidents Panel
              ===================================================== */}
          <section
            className="
              flex
              min-h-0
              min-w-0
              flex-col
              overflow-hidden
              rounded-lg
              border
              border-border
              bg-surface
            "
          >
            {/* Panel header */}
            <div className="shrink-0 border-b border-border px-4 py-3">
              <h2 className="text-sm font-semibold text-primary">
                Active Incidents
              </h2>

              <p className="mt-0.5 text-xs text-muted">
                Detected production issues
              </p>
            </div>

            {/* Incidents */}
            <div className="min-h-0 flex-1 overflow-hidden">
              <IncidentsPanel onSelect={setSelectedIncident} hiddenIds={notOpen} />
            </div>
          </section>
        </div>
      </main>

      {/* Incident Drawer */}
      <IncidentDrawer
        key={selectedIncident?._id ?? "none"}
        incident={selectedIncident}
        onClose={() => setSelectedIncident(null)}
        onStatusChange={onStatusChange}
      />
    </div>
  );
}
