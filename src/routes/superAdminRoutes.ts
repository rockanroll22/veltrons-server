import { Router, type Response } from 'express';
import { z, ZodError } from 'zod';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import { requireUserType, type AuthenticatedRequest } from '../middleware/rbacMiddleware';
import {
  applyDailyCapAndExcess,
  calculateDiamondCombinedIncome,
  calculateTopupSplit,
  calculateWithdrawalPreview,
} from '../services/rewardCalculatorService';
import {
  getActiveRuleVersion,
  getRuleVersionHistory,
  updateRuleConfig,
} from '../services/ruleConfigService';
import {
  getLastDailySettlementSummary,
  runDailyMidnightSettlement,
} from '../services/dailySettlementService';
import { seedDemo20DaysInDatabase } from '../services/demoSeedService';
import type { ApiResponse } from '../types/common';
import type { UserType } from '../types/rules';

interface ManagedUserRecord {
  id: string;
  memberCode: string;
  walletAddress: string;
  userType: UserType;
  activePackageUsdt: number;
  status: 'ACTIVE' | 'PENDING' | 'SUSPENDED';
}

const managedUsers: ManagedUserRecord[] = [
  {
    id: 'usr-super-1',
    memberCode: 'BODH-SUPER1',
    walletAddress: '0x1111111111111111111111111111111111111111',
    userType: 'SUPER_ADMIN',
    activePackageUsdt: 0,
    status: 'ACTIVE',
  },
  {
    id: 'usr-admin-1',
    memberCode: 'BODH-EMP001',
    walletAddress: '0x2222222222222222222222222222222222222222',
    userType: 'ADMIN',
    activePackageUsdt: 0,
    status: 'ACTIVE',
  },
  {
    id: 'usr-pkg-1',
    memberCode: 'BODH-ACT100',
    walletAddress: '0x3333333333333333333333333333333333333333',
    userType: 'ACTIVE_PACKAGE_USER',
    activePackageUsdt: 100,
    status: 'ACTIVE',
  },
  {
    id: 'usr-free-1',
    memberCode: 'BODH-USR001',
    walletAddress: '0x4444444444444444444444444444444444444444',
    userType: 'USER',
    activePackageUsdt: 0,
    status: 'PENDING',
  },
];

const simulateSchema = z.object({
  topupAmountUsdt: z.number().positive().default(100),
  dailyIncomeUsdt: z.number().nonnegative().default(1350),
  diamondPoolIncomeUsdt: z.number().nonnegative().default(1500),
  otherIncomeUsdt: z.number().nonnegative().default(1000),
  diamondTier: z.enum(['DIAMOND', 'DOUBLE_DIAMOND', 'TRIPLE_DIAMOND']).default('DIAMOND'),
  withdrawalAmountUsdt: z.number().nonnegative().default(100),
});

export function createSuperAdminRouter(onRulesUpdated?: (version: number) => void) {
  const router = Router();

  router.use(requireUserType(['SUPER_ADMIN']));

  router.get('/rules', async (_req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    const [active, history] = await Promise.all([
      getActiveRuleVersion(),
      getRuleVersionHistory(),
    ]);
    res.json({
      success: true,
      data: {
        active,
        history,
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  router.put('/rules', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    try {
      const updated = await updateRuleConfig({
        config: req.body?.config,
        updatedBy: req.actorId ?? 'SUPER_ADMIN',
        note: typeof req.body?.note === 'string' ? req.body.note : undefined,
      });
      onRulesUpdated?.(updated.version);
      res.json({
        success: true,
        data: updated,
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      if (err instanceof ZodError) {
        res.status(400).json({
          success: false,
          error: {
            code: 'RULE_VALIDATION_ERROR',
            message: err.issues[0]?.message ?? 'Invalid rule configuration',
            details: err.flatten(),
          },
          meta: { timestamp: new Date().toISOString() },
        });
        return;
      }
      res.status(400).json({
        success: false,
        error: {
          code: 'RULE_UPDATE_FAILED',
          message: err instanceof Error ? err.message : 'Failed to update rules',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  });

  router.post('/rules/simulate', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    const parsed = simulateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid simulation input',
          details: parsed.error.flatten(),
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const { config } = await getActiveRuleVersion();
    const input = parsed.data;

    res.json({
      success: true,
      data: {
        topup: calculateTopupSplit(input.topupAmountUsdt, config),
        normalCap: applyDailyCapAndExcess(
          input.dailyIncomeUsdt,
          config.general.normalDailyMainWalletCapUsdt,
          config
        ),
        diamondCombined: calculateDiamondCombinedIncome({
          diamondPoolIncome: input.diamondPoolIncomeUsdt,
          otherEligibleIncome: input.otherIncomeUsdt,
          tier: input.diamondTier,
          config,
        }),
        withdrawal: calculateWithdrawalPreview(input.withdrawalAmountUsdt, config),
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  router.get('/users', async (_req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (!isDatabaseConfigured()) {
      res.json({
        success: true,
        data: {
          users: managedUsers,
          userTypes: ['USER', 'ACTIVE_PACKAGE_USER', 'ADMIN', 'SUPER_ADMIN'],
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const dbUsers = await prisma.user.findMany({
      take: 50,
      orderBy: { createdAt: 'desc' },
      include: {
        walletAddresses: { take: 1 },
      },
    });

    res.json({
      success: true,
      data: {
        users: dbUsers.map((u) => ({
          id: u.id,
          memberCode: u.memberCode,
          walletAddress: u.walletAddresses[0]?.walletAddress ?? u.referralCode,
          userType: 'USER' as UserType,
          activePackageUsdt: 0,
          status: u.status,
        })),
        userTypes: ['USER', 'ACTIVE_PACKAGE_USER', 'ADMIN', 'SUPER_ADMIN'],
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  router.get('/settlement/status', async (_req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    const lastRun = await getLastDailySettlementSummary();
    res.json({
      success: true,
      data: {
        schedule: '12:00 AM Daily (Asia/Kolkata)',
        lastRun,
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  router.post('/settlement/run', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    try {
      const dateKey =
        typeof req.body?.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.dateKey)
          ? req.body.dateKey
          : undefined;
      const summary = await runDailyMidnightSettlement(dateKey);
      res.json({
        success: true,
        data: summary,
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: {
          code: 'SETTLEMENT_FAILED',
          message: err instanceof Error ? err.message : 'Daily settlement failed',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  });

  router.post('/demo/seed-20-days', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    try {
      const startDay = Number(req.body?.startDay) || 1;
      const endDay = Number(req.body?.endDay) || 20;
      const result = await seedDemo20DaysInDatabase(startDay, endDay);
      res.json({
        success: true,
        data: result,
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: {
          code: err instanceof Error ? err.message : 'DEMO_SEED_FAILED',
          message: 'Could not seed 20-day demo data',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  });

  return router;
}
