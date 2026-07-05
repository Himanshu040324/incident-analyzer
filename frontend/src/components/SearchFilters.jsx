import { useState } from 'react';
import axios from 'axios';

export default function SearchFilters({ onResults }) {
  const [service, setService] = useState('');
  const [level, setLevel] = useState('');
  const [q, setQ] = useState('');

  const search = async () => {
    const params = {};
    if (service) params.service = service;
    if (level) params.level = level;
    if (q) params.q = q;
    const { data } = await axios.get('http://localhost:4000/api/logs', { params });
    onResults(data.logs);
  };

  return (
    <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
      <input placeholder="service" value={service} onChange={(e) => setService(e.target.value)} />
      <select value={level} onChange={(e) => setLevel(e.target.value)}>
        <option value="">all levels</option>
        <option value="ERROR">ERROR</option>
        <option value="WARN">WARN</option>
        <option value="INFO">INFO</option>
      </select>
      <input placeholder="search message..." value={q} onChange={(e) => setQ(e.target.value)} />
      <button onClick={search}>Search</button>
    </div>
  );
}