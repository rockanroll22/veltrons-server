import http from 'node:http';
import { Server } from 'socket.io';
import { createApp } from './app';
import { env } from './config/env';

let io: Server;
const app = createApp({
  onRulesUpdated: (version) => {
    io?.emit('rules:updated', { version, updatedAt: new Date().toISOString() });
  },
});
const server = http.createServer(app);

io = new Server(server, {
  cors: {
    origin: env.CORS_ORIGINS.split(',').map((origin) => origin.trim()),
    credentials: true,
  },
});

io.on('connection', (socket) => {
  socket.on('disconnect', () => {
    // Authenticated room cleanup handled in Phase 11
  });
});

server.listen(env.API_PORT, () => {
  console.log(`BODH API listening on port ${env.API_PORT} (${env.NODE_ENV})`);
});
