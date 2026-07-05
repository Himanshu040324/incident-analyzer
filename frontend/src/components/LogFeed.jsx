import { useEffect, useRef, useState } from 'react';
import { socket } from '../socket';

const LEVEL_COLORS = { ERROR: '#ef4444', CRITICAL: '#ef4444', WARN: '#f59e0b', INFO: '#6b7280' };

export default function LogFeed() {
  const [logs, setLogs] = useState([]);
  const feedRef = useRef(null);

  useEffect(() => {
    const handler = (log) => setLogs((prev) => [...prev.slice(-199), log]); // cap at 200
    socket.on('new-log', handler);
    return () => socket.off('new-log', handler);
  }, []);

  useEffect(() => {
    feedRef.current?.scrollTo({ top: feedRef.current.scrollHeight, behavior: 'smooth' });
  }, [logs]);

  return (
    <div ref={feedRef} style={{ height: '400px', overflowY: 'auto', background: '#111', padding: 8, fontFamily: 'monospace', fontSize: 13 }}>
      {logs.map((log, i) => (
        <div key={i} style={{ color: LEVEL_COLORS[log.level] || '#ccc' }}>
          [{new Date(log.timestamp).toLocaleTimeString()}] {log.service} — {log.level} — {log.message}
        </div>
      ))}
    </div>
  );
}