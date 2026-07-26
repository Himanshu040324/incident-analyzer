import { useEffect, useState } from "react";
import axios from "axios";
import RootCauseGraph from "./RootCauseGraph";

export default function IncidentDrawer({ incident, onClose }) {
  const [detail, setDetail] = useState(null);
  const [showGraph, setShowGraph] = useState(false);

  useEffect(() => {
    if (!incident?._id) return;

    // Reset to details view whenever a new incident is selected
    setShowGraph(false);

    axios
      .get(`http://localhost:4000/api/incidents/${incident._id}`)
      .then((res) => {
        setDetail(res.data);
      })
      .catch((err) => {
        console.error(err);
      });
  }, [incident]);

  if (!incident) return null;

  return (
    <div
      style={{
        position: "fixed",
        right: 0,
        top: 0,
        width: 400,
        height: "100%",
        background: "#1a1a1a",
        padding: 16,
        color: "#fff",
        overflowY: "auto",
      }}
    >
      <button onClick={onClose}>✕ Close</button>

      {!showGraph ? (
        <>
          <h3>{incident.service}</h3>

          <p>{incident.errorType}</p>

          <p>
            <strong>Severity:</strong> {incident.severity}
          </p>

          <p>
            <strong>First seen:</strong>{" "}
            {new Date(incident.firstSeenAt).toLocaleString()}
          </p>

          <p>
            <strong>Suppressed count:</strong>{" "}
            {detail?.suppressedCount ?? "..."}
          </p>

          <p>
            <strong>Sample Trace IDs</strong>
          </p>

          <ul>
            {incident.traceIds?.map((id) => (
              <li key={id}>{id}</li>
            ))}
          </ul>

          <button style={{ marginTop: 20 }} onClick={() => setShowGraph(true)}>
            View Root Cause Graph
          </button>
        </>
      ) : (
        <>
          <button
            style={{ marginBottom: 12 }}
            onClick={() => setShowGraph(false)}
          >
            ← Back
          </button>

          <RootCauseGraph incidentId={incident._id} />
        </>
      )}
    </div>
  );
}
