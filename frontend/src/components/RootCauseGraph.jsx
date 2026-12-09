import { useEffect, useState } from "react";
import ReactFlow, { Background, Controls } from "reactflow";
import "reactflow/dist/style.css";
import axios from "axios";
import { API_URL } from "../config";

const pct = (v) => `${Math.round(v * 100)}%`;

function candidateLabel(node, candidates = []) {
  const c = candidates.find((x) => x.incidentId === node.id);
  return c
    ? `${node.service}
${node.errorType}
root cause? ${pct(c.confidence)}`
    : `${node.service}
${node.errorType}`;
}

export default function RootCauseGraph({ incidentId }) {
  const [graph, setGraph] = useState({
    nodes: [],
    edges: [],
    candidates: [],
    truncated: false,
  });

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!incidentId) return;

    let cancelled = false;

    async function loadGraph() {
      try {
        setLoading(true);
        setError("");

        const { data } = await axios.get(
          `${API_URL}/api/incidents/${incidentId}/graph`
        );

        if (cancelled) return;

        const nodes = data.nodes.map((node, index) => ({
          id: node.id,
          data: {
            label: candidateLabel(node, data.rootCandidates),
          },
          position: {
            x: (index % 3) * 220,
            y: Math.floor(index / 3) * 140,
          },
          style:
            node.id === data.rootId
              ? {
                  background: "#8B0000",
                  color: "#fff",
                  border: "3px solid #ff4d4d",
                  borderRadius: 8,
                  padding: 10,
                }
              : {
                  background: "#2c2c2c",
                  color: "#fff",
                  border: "1px solid #666",
                  borderRadius: 8,
                  padding: 10,
                },
        }));

        const edges = data.edges.map((edge, index) => ({
          id: `edge-${index}`,
          source: edge.source,
          target: edge.target,
          label: `${(edge.delayMs / 1000).toFixed(1)} s${edge.traces > 1 ? ` · ${edge.traces} traces` : ""}`,
          animated: true,
        }));

        setGraph({ nodes, edges, candidates: data.rootCandidates || [], truncated: !!data.truncated });
      } catch {
        if (!cancelled) {
          setError("Failed to load root cause graph.");
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    loadGraph();

    return () => {
      cancelled = true;
    };
  }, [incidentId]);

  if (loading) {
    return <p>Loading graph...</p>;
  }

  if (error) {
    return <p>{error}</p>;
  }

  if (graph.nodes.length === 0) {
    return <p>No causal graph available.</p>;
  }

  return (
    <div>
      <div
        style={{
          width: "100%",
          height: 420,
          border: "1px solid #444",
          borderRadius: 8,
        }}
      >
        <ReactFlow nodes={graph.nodes} edges={graph.edges} fitView>
          <Background />
          <Controls />
        </ReactFlow>
      </div>

      {graph.truncated && (
        <p style={{ color: "#e0a030", fontSize: 13 }}>
          Graph truncated: more linked incidents exist than are shown.
        </p>
      )}

      {graph.candidates.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <h4 style={{ margin: "0 0 6px" }}>Likely root cause</h4>
          {graph.candidates.map((c, i) => (
            <details key={c.incidentId} open={i === 0} style={{ marginBottom: 6 }}>
              <summary>
                <strong>{c.service}</strong> — confidence {pct(c.confidence)} (score {c.score})
              </summary>
              <ul style={{ margin: "6px 0 0", paddingLeft: 20, fontSize: 13 }}>
                {c.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </details>
          ))}
          <p style={{ fontSize: 12, opacity: 0.7, marginTop: 6 }}>
            Ranked from timing and dependencies. This is correlation, not proof.
          </p>
        </div>
      )}
    </div>
  );
}