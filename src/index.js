// index.js — HTTP server entry point.

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import 'dotenv/config';

import { pool } from './db.js';
import productsRouter from './routes/products.js';

const app = express();
const PORT = process.env.PORT || 3000;

app.use(helmet({ contentSecurityPolicy: false })); // sane security headers
app.use(cors()); // allow the browser UI / any client to call the API
app.use(express.json());

// Serve the optional browse UI (bonus). Backend is what matters; this is convenience.
const __dirname = dirname(fileURLToPath(import.meta.url));
app.use(express.static(join(__dirname, '..', 'public')));

// GET /api/health — Render pings this to know the service is alive. We also check
// the DB so a "healthy" response really means "can serve traffic".
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected' });
  } catch {
    res.status(500).json({ status: 'error', db: 'disconnected' });
  }
});

app.use('/api/products', productsRouter);

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} (NODE_ENV=${process.env.NODE_ENV || 'development'})`);
});

// Graceful shutdown: on deploy/restart Render sends SIGTERM. Stop accepting new
// connections, drain the pool, then exit — avoids dropping in-flight requests.
function shutdown(signal) {
  console.log(`${signal} received, shutting down...`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
