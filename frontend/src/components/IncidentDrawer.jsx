import { useEffect, useState } from 'react';
import axios from 'axios';

export default function IncidentDrawer({ incident, onClose }) {
  const [detail, setDetail] = useState(null);

  useEffect(() => {
    if (!incident?._id) return;
    axios.get(`http://localhost:4000/api/incidents/${incident._id}`).then((res) => setDetail(res.data));
  }, [incident]);

  if (!incident) return null;

  return (
    <div style={{ position: 'fixed', right: 0, top: 0, width: 320, height: '100%', background: '#1a1a1a', padding: 16, color: '#fff' }}>
      <button onClick={onClose}>✕ close</button>
      <h3>{incident.service}</h3>
      <p>{incident.errorType}</p>
      <p><strong>Severity:</strong> {incident.severity}</p>
      <p><strong>First seen:</strong> {new Date(incident.firstSeenAt).toLocaleString()}</p>
      <p><strong>Suppressed count (blast radius):</strong> {detail?.suppressedCount ?? '...'}</p>
      <p><strong>Sample trace IDs:</strong></p>
      <ul>{incident.traceIds?.map((id) => <li key={id}>{id}</li>)}</ul>
    </div>
  );
}