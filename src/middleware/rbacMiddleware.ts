import type { NextFunction, Request, Response } from 'express';
import { verifyAuthToken } from '../services/jwtService';
import type { ApiResponse } from '../types/common';
import type { UserType } from '../types/rules';

export interface AuthenticatedRequest extends Request {
  userType?: UserType;
  actorId?: string;
  actorEmail?: string;
  walletAddress?: string;
}

export function requireUserType(allowed: UserType[]) {
  return (req: AuthenticatedRequest, res: Response<ApiResponse>, next: NextFunction) => {
    const authHeader = req.header('authorization') ?? '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      res.status(401).json({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Bearer authentication token required',
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    try {
      const payload = verifyAuthToken(match[1]);
      if (!allowed.includes(payload.role)) {
        res.status(403).json({
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: `Access restricted to: ${allowed.join(', ')}`,
          },
          meta: { timestamp: new Date().toISOString() },
        });
        return;
      }

      req.userType = payload.role;
      req.actorId = payload.sub;
      req.actorEmail = payload.email;
      req.walletAddress = payload.walletAddress;
      next();
    } catch (err) {
      const code = err instanceof Error ? err.message : 'INVALID_TOKEN';
      res.status(401).json({
        success: false,
        error: {
          code,
          message: 'Invalid or expired authentication token',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  };
}
