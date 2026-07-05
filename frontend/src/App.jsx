import { useState } from 'react';
import LogFeed from './components/LogFeed';
import SearchFilters from './components/SearchFilters';
import IncidentsPanel from './components/IncidentsPanel';
import IncidentDrawer from './components/IncidentDrawer';

export default function App() {
  const [searchResults, setSearchResults] = useState(null);
  const [selectedIncident, setSelectedIncident] = useState(null);

  return (
    <div style={{ display: 'flex', padding: 16, gap: 16 }}>
      <div style={{ flex: 2 }}>
        <SearchFilters onResults={setSearchResults} />
        <LogFeed />
        {searchResults && (
          <div style={{ marginTop: 12 }}>
            <h4>Search results ({searchResults.length})</h4>
            {searchResults.map((log, i) => <div key={i}>{log.service} — {log.message}</div>)}
          </div>
        )}
      </div>
      <div style={{ flex: 1 }}>
        <IncidentsPanel onSelect={setSelectedIncident} />
      </div>
      <IncidentDrawer incident={selectedIncident} onClose={() => setSelectedIncident(null)} />
    </div>
  );
}