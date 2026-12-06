import { useState } from "react";
import axios from "axios";
import { API_URL } from "../config";

export default function SearchFilters({ onResults }) {
  const [service, setService] = useState("");
  const [level, setLevel] = useState("");
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(false);

  const search = async () => {
    try {
      setLoading(true);

      const params = {};

      if (service) params.service = service;
      if (level) params.level = level;
      if (q) params.q = q;

      const { data } = await axios.get(`${API_URL}/api/logs`, {
        params,
      });

      onResults(data.logs);
    } catch (error) {
      console.error("Failed to search logs:", error);
      onResults([]);
    } finally {
      setLoading(false);
    }
  };

  const clearFilters = () => {
    setService("");
    setLevel("");
    setQ("");
    onResults(null);
  };

  return (
    <div className="flex w-full items-center gap-2">
      {/* Service */}
      <input
        type="text"
        placeholder="Service"
        value={service}
        onChange={(e) => setService(e.target.value)}
        className="
          h-9
          min-w-0
          flex-1
          rounded-md
          border
          border-border
          bg-app
          px-3
          text-sm
          text-primary
          outline-none
          placeholder:text-muted
          focus:border-accent
          focus:ring-1
          focus:ring-accent
        "
      />

      {/* Level */}
      <select
        value={level}
        onChange={(e) => setLevel(e.target.value)}
        className="
          h-9
          w-32
          shrink-0
          rounded-md
          border
          border-border
          bg-app
          px-3
          text-sm
          text-primary
          outline-none
          focus:border-accent
          focus:ring-1
          focus:ring-accent
        "
      >
        <option value="">All levels</option>
        <option value="ERROR">ERROR</option>
        <option value="WARN">WARN</option>
        <option value="INFO">INFO</option>
      </select>

      {/* Message */}
      <input
        type="text"
        placeholder="Search message..."
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            search();
          }
        }}
        className="
          h-9
          min-w-0
          flex-[1.5]
          rounded-md
          border
          border-border
          bg-app
          px-3
          text-sm
          text-primary
          outline-none
          placeholder:text-muted
          focus:border-accent
          focus:ring-1
          focus:ring-accent
        "
      />

      {/* Search */}
      <button
        type="button"
        onClick={search}
        disabled={loading}
        className="
          h-9
          shrink-0
          rounded-md
          bg-accent
          px-4
          text-sm
          font-medium
          text-white
          transition-colors
          hover:bg-accent-hover
          disabled:cursor-not-allowed
          disabled:opacity-60
        "
      >
        {loading ? "..." : "Search"}
      </button>

      {/* Clear */}
      {(service || level || q) && (
        <button
          type="button"
          onClick={clearFilters}
          className="
            h-9
            shrink-0
            rounded-md
            px-2
            text-xs
            font-medium
            text-muted
            transition-colors
            hover:bg-surface-hover
            hover:text-primary
          "
        >
          Clear
        </button>
      )}
    </div>
  );
}
