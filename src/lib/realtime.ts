import type { Server, Socket } from 'socket.io';
import { verifyAuthToken } from '../services/jwtService';

let ioInstance: Server | null = null;

export type RealtimeEventName =
  | 'income:credited'
  | 'deposit:confirmed'
  | 'withdrawal:updated'
  | 'settlement:completed'
  | 'dashboard:refresh'
  | 'rules:updated';

const ADMIN_ROLES = new Set(['DEVELOPER', 'SUPER_ADMIN', 'SUB_ADMIN', 'ADMIN']);

export function initRealtime(io: Server): void {
  ioInstance = io;

  io.on('connection', (socket: Socket) => {
    // Per-socket throttle on auth:join (max 10 attempts per 60s)
    const joinWindow = { count: 0, resetAt: Date.now() + 60_000 };

    const joinFromToken = (rawToken: unknown) => {
      const now = Date.now();
      if (now >= joinWindow.resetAt) {
        joinWindow.count = 0;
        joinWindow.resetAt = now + 60_000;
      }
      joinWindow.count += 1;
      if (joinWindow.count > 10) {
        socket.emit('auth:error', { code: 'RATE_LIMIT_EXCEEDED' });
        return;
      }

      if (typeof rawToken !== 'string' || !rawToken.trim()) return;
      try {
        const payload = verifyAuthToken(rawToken.trim());
        // Leave any previous authenticated rooms before joining new ones
        for (const room of socket.rooms) {
          if (room.startsWith('user:') || room === 'admins') {
            void socket.leave(room);
          }
        }
        if (payload.sub) {
          void socket.join(`user:${payload.sub}`);
        }
        if (payload.role && ADMIN_ROLES.has(payload.role)) {
          void socket.join('admins');
        }
      } catch {
        // Unauthenticated or expired token: leave socket connected only to public events
      }
    };

    const handshakeToken =
      socket.handshake.auth?.token ||
      (typeof socket.handshake.headers.authorization === 'string'
        ? socket.handshake.headers.authorization.replace(/^Bearer\s+/i, '')
        : '');
    if (handshakeToken) {
      joinFromToken(handshakeToken);
    }

    socket.on('auth:join', (payload: { token?: string } | undefined) => {
      joinFromToken(payload?.token);
    });

    socket.on('auth:leave', () => {
      for (const room of socket.rooms) {
        if (room.startsWith('user:') || room === 'admins') {
          void socket.leave(room);
        }
      }
    });
  });
}

export function emitUserUpdate(
  userId: string,
  event: RealtimeEventName,
  payload: Record<string, unknown> = {}
): void {
  if (!ioInstance || !userId) return;
  ioInstance.to(`user:${userId}`).emit(event, {
    ...payload,
    timestamp: new Date().toISOString(),
  });
}

export function emitUsersUpdate(
  userIds: string[],
  event: RealtimeEventName,
  payload: Record<string, unknown> = {}
): void {
  if (!ioInstance || userIds.length === 0) return;
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  if (uniqueIds.length === 0) return;
  const enriched = { ...payload, timestamp: new Date().toISOString() };
  let target = ioInstance.to(`user:${uniqueIds[0]}`);
  for (let i = 1; i < uniqueIds.length; i++) {
    target = target.to(`user:${uniqueIds[i]}`);
  }
  target.emit(event, enriched);
}

export function emitAdminUpdate(
  event: RealtimeEventName = 'dashboard:refresh',
  payload: Record<string, unknown> = {}
): void {
  if (!ioInstance) return;
  ioInstance.to('admins').emit(event, {
    ...payload,
    timestamp: new Date().toISOString(),
  });
}
