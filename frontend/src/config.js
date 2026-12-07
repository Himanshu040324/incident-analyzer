// Backend base URL. Override with VITE_API_URL in frontend/.env
export const API_URL = import.meta.env.VITE_API_URL || "http://localhost:4000";

// Key for the analyst actions (feedback buttons). It is bundled into the page, so it only
// keeps casual callers out; real per-user auth is future work (see IMPROVEMENT_PLAN.md).
export const API_KEY = import.meta.env.VITE_API_KEY || "";
