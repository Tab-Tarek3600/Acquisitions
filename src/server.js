import app from './app.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0'; // bind all interfaces so Docker port mapping works
const SHUTDOWN_TIMEOUT = Number(process.env.SHUTDOWN_TIMEOUT || 10000);

const server = app.listen(PORT, HOST, () => {
  console.log(`Listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT} (${process.env.NODE_ENV || 'development'})`);
});

/**
 * Docker sends SIGTERM on `docker stop` / `docker compose down` (with a 10s
 * grace period by default): stop accepting connections, let in-flight requests
 * finish, then exit. Without this the container is SIGKILLed mid-request.
 */
function shutdown(signal) {
  console.log(`${signal} received — closing HTTP server…`);
  server.close(() => {
    console.log('HTTP server closed.');
    process.exit(0);
  });
  setTimeout(() => {
    console.error(`Forced shutdown after ${SHUTDOWN_TIMEOUT}ms`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT).unref();
}

['SIGTERM', 'SIGINT'].forEach((signal) => process.once(signal, () => shutdown(signal)));

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

export default server;
