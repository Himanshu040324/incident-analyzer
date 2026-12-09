const express = require("express");

// /healthz  the process is up (never touches dependencies; for liveness probes)
// /readyz   every dependency answers within the timeout (for readiness probes)
//
// `checks` is { name: async () => void }; a check passes if it resolves, fails if it throws.
function createHealthRouter({ checks, timeoutMs = 2000 }) {
  const router = express.Router();

  router.get("/healthz", (req, res) => res.json({ status: "ok" }));

  router.get("/readyz", async (req, res) => {
    const results = await Promise.all(
      Object.entries(checks).map(async ([name, check]) => {
        let timer;
        try {
          await Promise.race([
            check(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
            }),
          ]);
          return [name, "ok"];
        } catch (err) {
          return [name, `down: ${err.message}`];
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    const dependencies = Object.fromEntries(results);
    const ready = results.every(([, state]) => state === "ok");
    res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "not_ready", dependencies });
  });

  return router;
}

module.exports = { createHealthRouter };
