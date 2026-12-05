import { Router, type Response } from 'express';
import { z } from 'zod';
import { requireUserType, type AuthenticatedRequest } from '../middleware/rbacMiddleware';
import { authenticateAdmin } from '../services/adminAuthService';
import type { ApiResponse } from '../types/common';

export const authRouter = Router();

const adminLoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

authRouter.post('/admin/login', (req, res: Response<ApiResponse>) => {
  const parsed = adminLoginSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Valid email and password are required',
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  try {
    const result = authenticateAdmin(parsed.data.email, parsed.data.password);
    res.json({
      success: true,
      data: result,
      meta: { timestamp: new Date().toISOString() },
    });
  } catch {
    res.status(401).json({
      success: false,
      error: {
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password',
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
});

authRouter.get(
  '/me',
  requireUserType(['USER', 'ACTIVE_PACKAGE_USER', 'ADMIN', 'SUPER_ADMIN']),
  (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    res.json({
      success: true,
      data: {
        userId: req.actorId,
        role: req.userType,
        email: req.actorEmail,
        walletAddress: req.walletAddress,
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
);
