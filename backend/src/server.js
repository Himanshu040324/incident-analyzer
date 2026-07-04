const express = require('express');
const cors = require('cors');
const logsRouter = require('./routes/logs');

const app = express();
app.use(cors());
app.use('/api', logsRouter);

const PORT = 4000;
app.listen(PORT, () => console.log(`🚀 API running on http://localhost:${PORT}`));