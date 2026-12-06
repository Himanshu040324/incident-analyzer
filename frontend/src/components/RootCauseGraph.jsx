import { useEffect, useState } from "react";
import ReactFlow, { Background, Controls } from "reactflow";
import "reactflow/dist/style.css";
import axios from "axios";
import { API_URL } from "../config";

export default function RootCauseGraph({ incidentId }) {
  const [graph, setGraph] = useState({
    nodes: [],
    edges: [],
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
            label: `${node.service}\n${node.errorType}`,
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
          label: `${(edge.delayMs / 1000).toFixed(1)} s`,
          animated: true,
        }));

        setGraph({ nodes, edges });
      } catch (err) {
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
  );
}