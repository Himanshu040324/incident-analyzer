import { useEffect, useState } from 'react';
import axios from 'axios';
import { socket } from '../socket';

const badgeColor = { CRITICAL: '#ef4444', WARNING: '#f59e0b' };

export default function IncidentsPanel({ onSelect }) {
  const [incidents, setIncidents] = useState([]);

  useEffect(() => {
    axios.get('http://localhost:4000/api/incidents').then((res) => setIncidents(res.data));
    const handler = (incident) => setIncidents((prev) => [incident, ...prev]);
    socket.on('new-incident', handler);
    return () => socket.off('new-incident', handler);
  }, []);

  return (
    <div>
      <h3>Active Incidents ({incidents.length})</h3>
      {incidents.map((inc) => (
        <div key={inc.fingerprint || inc._id} onClick={() => onSelect(inc)} style={{ cursor: 'pointer', padding: 8, borderLeft: `4px solid ${badgeColor[inc.severity]}`, marginBottom: 6, background: '#1a1a1a' }}>
          <strong>{inc.service}</strong> — {inc.errorType}
          <div style={{ fontSize: 12, color: '#999' }}>{inc.severity} · {new Date(inc.firstSeenAt || inc.timestamp).toLocaleTimeString()}</div>
        </div>
      ))}
    </div>
  );
}