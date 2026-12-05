import type { NextFunction, Request, Response } from 'express';
import type { ApiResponse } from '../types/common';
import type { UserType } from '../types/rules';

const VALID_USER_TYPES: UserType[] = ['USER', 'ACTIVE_PACKAGE_USER', 'ADMIN', 'SUPER_ADMIN'];

export interface AuthenticatedRequest extends Request {
  userType?: UserType;
  actorId?: string;
}

export function requireUserType(allowed: UserType[]) {
  return (req: AuthenticatedRequest, res: Response<ApiResponse>, next: NextFunction) => {
    const rawRole = String(req.header('x-user-role') ?? '').toUpperCase() as UserType;
    if (!VALID_USER_TYPES.includes(rawRole)) {
      res.status(401).json({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Missing or invalid x-user-role header',
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    if (!allowed.includes(rawRole)) {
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

    req.userType = rawRole;
    req.actorId = req.header('x-actor-id') ?? `${rawRole}_SESSION`;
    next();
  };
}
