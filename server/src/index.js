import { createServerRuntime } from './bootstrap/runtime.js';

const PORT = Number(process.env.PORT || 4000);
const DB_PATH = process.env.DB_PATH || './data/interlock.db';
const CORS_ORIGIN = process.env.CORS_ORIGIN || 'http://localhost:5173';

const runtime = createServerRuntime({
  dbPath: DB_PATH,
  corsOrigin: CORS_ORIGIN,
});

const server = runtime.app.listen(PORT, () => {
  console.log(`Factory Traffic Interlock server listening on port ${PORT}`);
});

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(async () => {
    await runtime.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
