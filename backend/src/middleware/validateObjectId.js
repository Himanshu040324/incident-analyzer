const { ObjectId } = require("mongodb");

// Validates a route param as a Mongo ObjectId and exposes it as req.objectId.
// Returns 400 instead of letting `new ObjectId(bad)` surface as a 500.
function validateObjectId(param = "id") {
  return (req, res, next) => {
    const raw = req.params[param];
    if (typeof raw !== "string" || !/^[0-9a-fA-F]{24}$/.test(raw)) {
      return res.status(400).json({ error: "Invalid incident ID", code: "invalid_id" });
    }
    req.objectId = new ObjectId(raw);
    next();
  };
}

module.exports = { validateObjectId };
