// Express application: routes (GET /health, POST /decide) and server startup.
import express from 'express';

export function createApp() {
  const app = express();
  // TODO: GET /health, POST /decide, raw body parsing, error handler.
  return app;
}

export function startServer(port = process.env.PORT || 3000) {
  // TODO: bind to 0.0.0.0 and log startup.
  return createApp().listen(port, '0.0.0.0');
}

// TODO: start the server when run directly (npm start).
