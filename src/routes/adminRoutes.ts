import { Router, type Response } from 'express';
import { requireUserType, type AuthenticatedRequest } from '../middleware/rbacMiddleware';
import { getActiveRuleVersion } from '../services/ruleConfigService';
import type { ApiResponse } from '../types/common';

export const adminRouter = Router();

adminRouter.use(requireUserType(['ADMIN', 'SUPER_ADMIN']));

adminRouter.get('/overview', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const activeRule = await getActiveRuleVersion();
  res.json({
    success: true,
    data: {
      viewerRole: req.userType,
      activeRuleVersion: activeRule.version,
      simulationOnly: activeRule.config.simulationOnly,
      summary: {
        totalUsers: 4,
        activePackageUsers: 1,
        adminEmployees: 1,
        pendingWithdrawals: 0,
      },
    },
    meta: { timestamp: new Date().toISOString() },
  });
});
