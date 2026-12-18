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
import { claimReservedDownlineGlobalIncome } from '../services/topupService';
import {
  ensureSystemPoolWallets,
  ensureUserWallets,
  postLedgerTransaction,
} from '../services/ledgerService';
import {
  executeHotWalletPayout,
  getHotWalletStatus,
  getTreasuryConfig,
  toggleUserWithdrawalBlock,
  updateTreasuryConfig,
} from '../services/treasuryService';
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

  router.use(requireUserType(['SUPER_ADMIN', 'DEVELOPER']));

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

    const [
      dbUsers,
      treasury,
      poolWallets,
      depositAgg,
      incomeAgg,
      userMainWalletAgg,
      userSalaryWalletAgg,
      wdPaidAgg,
      wdPendingAgg,
    ] = await Promise.all([
      prisma.user.findMany({
        take: 100,
        orderBy: { createdAt: 'desc' },
        include: {
          walletAddresses: { take: 1 },
          wallets: true,
          packageOrders: { where: { status: 'CONFIRMED' }, select: { amountUsdt: true } },
          vipMemberships: { where: { status: 'QUALIFIED' }, orderBy: { vipLevel: 'desc' }, take: 1 },
          diamondMemberships: { where: { status: 'QUALIFIED' }, orderBy: { createdAt: 'desc' }, take: 1 },
          _count: { select: { sponsoredMembers: true } },
        },
      }),
      getTreasuryConfig(),
      prisma.wallet.findMany({
        where: { userId: null },
        select: { walletType: true, balance: true, totalCredited: true, totalDebited: true },
      }),
      prisma.packageOrder.aggregate({
        where: { status: 'CONFIRMED' },
        _sum: { amountUsdt: true },
        _count: true,
      }),
      prisma.incomeRecord.aggregate({
        _sum: { grossAmount: true, netMainAmount: true },
      }),
      prisma.wallet.aggregate({
        where: { userId: { not: null }, walletType: 'MAIN' },
        _sum: { balance: true, totalCredited: true, totalDebited: true },
      }),
      prisma.wallet.aggregate({
        where: { userId: { not: null }, walletType: 'SALARY_QUALIFICATION' },
        _sum: { balance: true },
      }),
      prisma.withdrawalRequest.aggregate({
        where: { status: { in: ['CONFIRMED', 'BROADCASTED'] } },
        _sum: { amountUsdt: true, feeUsdt: true },
        _count: true,
      }),
      prisma.withdrawalRequest.aggregate({
        where: { status: { in: ['UNDER_REVIEW', 'REQUESTED'] } },
        _sum: { amountUsdt: true, feeUsdt: true },
        _count: true,
      }),
    ]);

    res.json({
      success: true,
      data: {
        users: dbUsers.map((u) => {
          const totalTopupUsdt = u.packageOrders.reduce((s, o) => s + Number(o.amountUsdt), 0);
          const mainWallet = u.wallets.find((w) => w.walletType === 'MAIN');
          const salaryWallet = u.wallets.find((w) => w.walletType === 'SALARY_QUALIFICATION');
          const isActivePackageUser = totalTopupUsdt > 0;
          return {
            id: u.id,
            memberCode: u.memberCode,
            walletAddress: u.walletAddresses[0]?.walletAddress ?? u.referralCode,
            userType: (isActivePackageUser ? 'ACTIVE_PACKAGE_USER' : 'USER') as UserType,
            isActivePackageUser,
            activePackageUsdt: totalTopupUsdt,
            mainWalletUsdt: Number(mainWallet?.balance ?? 0),
            salaryWalletUsdt: Number(salaryWallet?.balance ?? 0),
            directLegsCount: u._count.sponsoredMembers,
            vipLevel: u.vipMemberships[0]?.vipLevel ?? 0,
            diamondTier: u.diamondMemberships[0]?.diamondTier ?? null,
            isWithdrawalBlocked: treasury.blockedWithdrawalUserIds.includes(u.id),
            status: u.status,
            createdAt: u.createdAt.toISOString(),
          };
        }),
        userTypes: ['USER', 'ACTIVE_PACKAGE_USER', 'ADMIN', 'SUPER_ADMIN', 'DEVELOPER'],
        systemPools: poolWallets.map((p) => ({
          walletType: p.walletType,
          balanceUsdt: Number(p.balance),
          totalCollectedUsdt: Number(p.totalCredited),
          totalPaidUsdt: Number(p.totalDebited),
        })),
        financialSummary: {
          totalDepositsUsdt: Number(depositAgg._sum.amountUsdt ?? 0),
          totalDepositOrders: depositAgg._count,
          totalGrossIncomeUsdt: Number(incomeAgg._sum.grossAmount ?? 0),
          totalNetIncomeUsdt: Number(incomeAgg._sum.netMainAmount ?? 0),
          totalUserCreditedUsdt: Number(userMainWalletAgg._sum.totalCredited ?? 0),
          availableForWithdrawalUsdt: Number(userMainWalletAgg._sum.balance ?? 0),
          totalSalaryLockedUsdt: Number(userSalaryWalletAgg._sum.balance ?? 0),
          totalWithdrawnPaidUsdt: Number(wdPaidAgg._sum.amountUsdt ?? 0),
          totalWithdrawnPendingUsdt: Number(wdPendingAgg._sum.amountUsdt ?? 0),
          totalWithdrawalChargesUsdt:
            Number(wdPaidAgg._sum.feeUsdt ?? 0) + Number(wdPendingAgg._sum.feeUsdt ?? 0),
          totalWithdrawalCount: wdPaidAgg._count + wdPendingAgg._count,
        },
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  // Full User Detail Modal endpoint (Super Admin & Developer)
  router.get('/users/:userId/details', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    const targetUserId = String(req.params.userId ?? '');
    if (!isDatabaseConfigured()) {
      res.status(400).json({
        success: false,
        error: { code: 'DB_REQUIRED', message: 'Database required for user details.' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const [
      user,
      myReferral,
      treasury,
      orders,
      withdrawals,
      incomeRecords,
      incomeByType,
      directReferrals,
      teamCount,
    ] = await Promise.all([
      prisma.user.findUnique({
        where: { id: targetUserId },
        include: {
          walletAddresses: { take: 1 },
          wallets: true,
          salaryCycles: { orderBy: { createdAt: 'desc' }, take: 5 },
          salaryQualifications: { orderBy: { createdAt: 'desc' }, take: 5 },
          vipMemberships: { orderBy: { vipLevel: 'desc' }, take: 5 },
          diamondMemberships: { orderBy: { createdAt: 'desc' }, take: 5 },
        },
      }),
      prisma.referral.findUnique({
        where: { userId: targetUserId },
        include: {
          sponsor: { include: { walletAddresses: { take: 1 } } },
        },
      }),
      getTreasuryConfig(),
      prisma.packageOrder.findMany({
        where: { userId: targetUserId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.withdrawalRequest.findMany({
        where: { userId: targetUserId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.incomeRecord.findMany({
        where: { userId: targetUserId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.incomeRecord.groupBy({
        by: ['incomeType'],
        where: { userId: targetUserId },
        _sum: { grossAmount: true, netMainAmount: true },
        _count: true,
      }),
      prisma.referral.findMany({
        where: { sponsorId: targetUserId },
        include: {
          member: {
            include: {
              walletAddresses: { take: 1 },
              packageOrders: { where: { status: 'CONFIRMED' }, select: { amountUsdt: true } },
            },
          },
        },
        orderBy: { joinedAt: 'desc' },
      }),
      prisma.memberClosure.count({ where: { ancestorId: targetUserId } }),
    ]);

    if (!user) {
      res.status(404).json({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: 'User not found.' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const confirmedOrders = orders.filter((o) => o.status === 'CONFIRMED');
    const firstConfirmedOrder = confirmedOrders[confirmedOrders.length - 1] ?? null;
    const totalTopupUsdt = confirmedOrders.reduce((s, o) => s + Number(o.amountUsdt), 0);
    const mainWallet = user.wallets.find((w) => w.walletType === 'MAIN');
    const salaryWallet = user.wallets.find((w) => w.walletType === 'SALARY_QUALIFICATION');
    const activeCycle = user.salaryCycles.find((c) => c.status === 'IN_PROGRESS');
    const latestQual = user.salaryQualifications[0];

    const totalGrossEarned = incomeByType.reduce(
      (s, g) => s + Number(g._sum.grossAmount ?? 0),
      0
    );
    const totalNetEarned = incomeByType.reduce(
      (s, g) => s + Number(g._sum.netMainAmount ?? 0),
      0
    );
    const totalWithdrawnPaid = withdrawals
      .filter((w) => w.status === 'CONFIRMED' || w.status === 'BROADCASTED')
      .reduce((s, w) => s + Number(w.amountUsdt), 0);
    const totalWithdrawnPending = withdrawals
      .filter((w) => w.status === 'UNDER_REVIEW' || w.status === 'REQUESTED')
      .reduce((s, w) => s + Number(w.amountUsdt), 0);
    const totalWithdrawalFees = withdrawals
      .filter((w) => w.status !== 'REJECTED')
      .reduce((s, w) => s + Number(w.feeUsdt), 0);

    res.json({
      success: true,
      data: {
        user: {
          id: user.id,
          memberCode: user.memberCode,
          walletAddress: user.walletAddresses[0]?.walletAddress ?? user.referralCode,
          referralCode: user.referralCode,
          status: user.status,
          isActivePackageUser: totalTopupUsdt > 0,
          isWithdrawalBlocked: treasury.blockedWithdrawalUserIds.includes(user.id),
          joinedAt: user.createdAt.toISOString(),
          activatedAt:
            firstConfirmedOrder?.confirmedAt?.toISOString() ??
            firstConfirmedOrder?.createdAt?.toISOString() ??
            null,
          sponsoredBy: myReferral?.sponsor
            ? {
                memberCode: myReferral.sponsor.memberCode,
                walletAddress:
                  myReferral.sponsor.walletAddresses[0]?.walletAddress ??
                  myReferral.sponsor.referralCode,
              }
            : null,
          mainWalletUsdt: Number(mainWallet?.balance ?? 0),
          mainWalletTotalCredited: Number(mainWallet?.totalCredited ?? 0),
          mainWalletTotalDebited: Number(mainWallet?.totalDebited ?? 0),
          salaryWalletUsdt: Number(salaryWallet?.balance ?? 0),
          totalTopupUsdt,
          qualifiedDailySalaryUsdt: Number(latestQual?.dailySalary ?? activeCycle?.dailySalary ?? 0),
          salaryCycleStatus: activeCycle?.status ?? null,
          salaryCycleEndsAt: activeCycle?.endsAt?.toISOString() ?? null,
          vipLevel: user.vipMemberships[0]?.vipLevel ?? 0,
          diamondTier: user.diamondMemberships[0]?.diamondTier ?? null,
          directLegsCount: directReferrals.length,
          totalTeamSize: teamCount,
          totalGrossEarnedUsdt: totalGrossEarned,
          totalNetEarnedUsdt: totalNetEarned,
          totalWithdrawnPaidUsdt: totalWithdrawnPaid,
          totalWithdrawnPendingUsdt: totalWithdrawnPending,
          totalWithdrawalFeesUsdt: totalWithdrawalFees,
        },
        incomeSummary: incomeByType.map((g) => ({
          incomeType: g.incomeType,
          count: g._count,
          grossUsdt: Number(g._sum.grossAmount ?? 0),
          netUsdt: Number(g._sum.netMainAmount ?? 0),
        })),
        deposits: orders.map((o) => ({
          id: o.id,
          orderNumber: o.orderNumber,
          amountUsdt: Number(o.amountUsdt),
          status: o.status,
          createdAt: o.createdAt.toISOString(),
        })),
        withdrawals: withdrawals.map((w) => ({
          id: w.id,
          amountUsdt: Number(w.amountUsdt),
          feeUsdt: Number(w.feeUsdt),
          destinationWallet: w.destinationWallet,
          status: w.status,
          txHash: w.txHash,
          createdAt: w.createdAt.toISOString(),
        })),
        incomeRecords: incomeRecords.map((r) => ({
          id: r.id,
          incomeType: r.incomeType,
          grossAmount: Number(r.grossAmount),
          netMainAmount: Number(r.netMainAmount),
          isSimulated: r.isSimulated,
          metadata: r.metadata ?? null,
          createdAt: r.createdAt.toISOString(),
        })),
        directLegs: directReferrals.map((r, idx) => ({
          legNumber: idx + 1,
          memberCode: r.member.memberCode,
          walletAddress: r.member.walletAddresses[0]?.walletAddress ?? r.member.referralCode,
          joinedAt: r.joinedAt.toISOString(),
          totalTopupUsdt: r.member.packageOrders.reduce((s, o) => s + Number(o.amountUsdt), 0),
        })),
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  // Update a user's wallet address + referral ID (Super Admin & Developer only; old wallet is removed everywhere)
  router.post('/users/:userId/wallet', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    const rawWallet = typeof req.body?.walletAddress === 'string' ? req.body.walletAddress.trim() : '';
    if (!/^0x[a-fA-F0-9]{40}$/.test(rawWallet)) {
      res.status(400).json({
        success: false,
        error: { code: 'INVALID_WALLET', message: 'Must be a valid 0x EVM wallet address.' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const normalizedWallet = rawWallet.toLowerCase();
    const targetUserId = String(req.params.userId ?? '');

    if (!isDatabaseConfigured()) {
      res.status(400).json({
        success: false,
        error: { code: 'DB_REQUIRED', message: 'Database connection required to update user wallet.' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    try {
      const updated = await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: targetUserId },
          include: { walletAddresses: true },
        });
        if (!user) {
          throw new Error('USER_NOT_FOUND');
        }

        const conflict = await tx.user.findFirst({
          where: {
            id: { not: targetUserId },
            OR: [
              { referralCode: normalizedWallet },
              { walletAddresses: { some: { walletAddress: normalizedWallet } } },
            ],
          },
          select: { id: true, memberCode: true },
        });
        if (conflict) {
          throw new Error(`WALLET_ALREADY_IN_USE:${conflict.memberCode}`);
        }

        const oldWallet = user.walletAddresses[0]?.walletAddress ?? user.referralCode;

        await tx.user.update({
          where: { id: targetUserId },
          data: { referralCode: normalizedWallet },
        });

        if (user.walletAddresses.length > 0) {
          await tx.walletAddress.updateMany({
            where: { userId: targetUserId },
            data: { walletAddress: normalizedWallet },
          });
        } else {
          await tx.walletAddress.create({
            data: {
              userId: targetUserId,
              walletAddress: normalizedWallet,
              walletProvider: 'BSC_WALLET',
              chainId: 56,
              isPrimary: true,
              verifiedAt: new Date(),
            },
          });
        }

        // Invalidate existing sessions so the old wallet cannot stay logged in
        await tx.userSession.deleteMany({ where: { userId: targetUserId } });

        await tx.auditLog.create({
          data: {
            actorId: null,
            action: 'UPDATE_USER_WALLET',
            entityType: 'USER',
            entityId: targetUserId,
            details: {
              actorEmail: req.actorEmail ?? req.userType ?? 'ADMIN',
              oldWallet,
              oldReferralCode: user.referralCode,
              newWallet: normalizedWallet,
            },
          },
        });

        return {
          userId: targetUserId,
          memberCode: user.memberCode,
          oldWallet,
          walletAddress: normalizedWallet,
          referralCode: normalizedWallet,
        };
      });

      res.json({
        success: true,
        data: updated,
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update wallet address';
      const status = msg === 'USER_NOT_FOUND' ? 404 : msg.startsWith('WALLET_ALREADY_IN_USE') ? 409 : 400;
      res.status(status).json({
        success: false,
        error: {
          code: status === 409 ? 'WALLET_ALREADY_IN_USE' : 'WALLET_UPDATE_FAILED',
          message: msg.startsWith('WALLET_ALREADY_IN_USE:')
            ? `Wallet already belongs to ${msg.split(':')[1]}.`
            : msg,
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  });

  // Delete a user and all associated records (Developer ONLY)
  router.delete('/users/:userId', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (req.userType !== 'DEVELOPER') {
      res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Only Developer has permission to delete users.',
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const targetUserId = String(req.params.userId ?? '');
    if (!isDatabaseConfigured()) {
      res.status(400).json({
        success: false,
        error: { code: 'DB_REQUIRED', message: 'Database connection required to delete user.' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    try {
      const deleted = await prisma.$transaction(
        async (tx) => {
          const user = await tx.user.findUnique({
            where: { id: targetUserId },
            include: { walletAddresses: { take: 1 } },
          });
          if (!user) {
            throw new Error('USER_NOT_FOUND');
          }

          const userWallets = await tx.wallet.findMany({
            where: { userId: targetUserId },
            select: { id: true },
          });
          const walletIds = userWallets.map((w) => w.id);

          const userOrders = await tx.packageOrder.findMany({
            where: { userId: targetUserId },
            select: { blockchainTransactionId: true },
          });
          const txIds = userOrders
            .map((o) => o.blockchainTransactionId)
            .filter((id): id is string => Boolean(id));

          await tx.incomeRecord.deleteMany({ where: { userId: targetUserId } });
          if (walletIds.length > 0) {
            await tx.ledgerEntry.deleteMany({ where: { walletId: { in: walletIds } } });
          }
          await tx.withdrawalRequest.deleteMany({ where: { userId: targetUserId } });
          await tx.packageOrder.deleteMany({ where: { userId: targetUserId } });
          if (txIds.length > 0) {
            await tx.blockchainTransaction.deleteMany({ where: { id: { in: txIds } } });
          }
          await tx.salaryCycle.deleteMany({ where: { userId: targetUserId } });
          await tx.salaryQualification.deleteMany({ where: { userId: targetUserId } });
          await tx.vipMembership.deleteMany({ where: { userId: targetUserId } });
          await tx.diamondMembership.deleteMany({ where: { userId: targetUserId } });
          await tx.notification.deleteMany({ where: { userId: targetUserId } });
          await tx.memberClosure.deleteMany({
            where: { OR: [{ ancestorId: targetUserId }, { descendantId: targetUserId }] },
          });
          await tx.referral.deleteMany({
            where: { OR: [{ userId: targetUserId }, { sponsorId: targetUserId }] },
          });
          await tx.wallet.deleteMany({ where: { userId: targetUserId } });
          await tx.walletAddress.deleteMany({ where: { userId: targetUserId } });
          await tx.userSession.deleteMany({ where: { userId: targetUserId } });
          await tx.userRole.deleteMany({ where: { userId: targetUserId } });
          await tx.userProfile.deleteMany({ where: { userId: targetUserId } });
          await tx.auditLog.updateMany({
            where: { actorId: targetUserId },
            data: { actorId: null },
          });
          await tx.user.delete({ where: { id: targetUserId } });

          const walletAddr = user.walletAddresses[0]?.walletAddress ?? user.referralCode;
          await tx.auditLog.create({
            data: {
              actorId: null,
              action: 'DELETE_USER',
              entityType: 'USER',
              entityId: targetUserId,
              details: {
                actorEmail: req.actorEmail ?? req.userType ?? 'DEVELOPER',
                memberCode: user.memberCode,
                walletAddress: walletAddr,
              },
            },
          });

          return { userId: targetUserId, memberCode: user.memberCode, walletAddress: walletAddr };
        },
        { maxWait: 10000, timeout: 20000 }
      );

      res.json({
        success: true,
        data: deleted,
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete user';
      res.status(msg === 'USER_NOT_FOUND' ? 404 : 400).json({
        success: false,
        error: { code: 'USER_DELETE_FAILED', message: msg },
        meta: { timestamp: new Date().toISOString() },
      });
    }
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

  // Developer ONLY: Sync / claim any unclaimed 15-Down reserved Global Team seats for all active users
  router.post('/developer/sync-global-seats', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (req.userType !== 'DEVELOPER') {
      res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Only Developer can sync Global Team seats.',
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    if (!isDatabaseConfigured()) {
      res.status(400).json({
        success: false,
        error: { code: 'DB_REQUIRED', message: 'Database connection required.' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    try {
      const activeRule = await getActiveRuleVersion();
      const result = await prisma.$transaction(
        async (tx) => {
          const [systemWallets, ruleRow, activeMembers] = await Promise.all([
            ensureSystemPoolWallets(tx),
            tx.rewardRuleVersion.findFirst({ orderBy: { versionNumber: 'desc' } }),
            tx.user.findMany({
              where: {
                status: 'ACTIVE',
                packageOrders: { some: { status: 'CONFIRMED' } },
                userRoles: { none: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } } },
              },
              orderBy: { createdAt: 'asc' },
              select: { id: true },
            }),
          ]);

          const globalPoolWalletId = systemWallets.get('GLOBAL_TEAM_POOL')!;
          let totalClaimedSeats = 0;
          let totalClaimedUsdt = 0;

          for (const member of activeMembers) {
            const claimed = await claimReservedDownlineGlobalIncome(tx, {
              userId: member.id,
              globalPoolWalletId,
              ruleVersionId: ruleRow?.id,
              config: activeRule.config,
            });
            totalClaimedSeats += claimed.claimedSeats;
            totalClaimedUsdt = Math.round((totalClaimedUsdt + claimed.claimedUsdt) * 100) / 100;
          }

          return {
            membersChecked: activeMembers.length,
            totalClaimedSeats,
            totalClaimedUsdt,
          };
        },
        { maxWait: 10000, timeout: 30000 }
      );

      res.json({
        success: true,
        data: result,
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: {
          code: 'SYNC_GLOBAL_FAILED',
          message: err instanceof Error ? err.message : 'Failed to sync Global Team seats',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  });

  // Developer ONLY: Create initial Root User when Member Directory has 0 members
  router.post('/developer/create-root-user', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (req.userType !== 'DEVELOPER') {
      res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Only Developer can create the Root User.',
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    if (!isDatabaseConfigured()) {
      res.status(400).json({
        success: false,
        error: { code: 'DB_REQUIRED', message: 'Database connection required.' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const rawAddr = String((req.body as { walletAddress?: unknown })?.walletAddress ?? '').trim().toLowerCase();
    if (rawAddr && !/^0x[a-f0-9]{40}$/.test(rawAddr)) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_WALLET',
          message: 'Invalid EVM wallet address format (must be 0x + 40 hex chars).',
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    try {
      const existingMember = await prisma.user.findFirst({
        where: {
          userRoles: { none: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } } },
        },
        select: { id: true, memberCode: true },
      });
      if (existingMember) {
        res.status(400).json({
          success: false,
          error: {
            code: 'ROOT_ALREADY_EXISTS',
            message: `A root/member user (${existingMember.memberCode}) already exists.`,
          },
          meta: { timestamp: new Date().toISOString() },
        });
        return;
      }

      const walletAddress =
        rawAddr || `0xba3cde512b5a236828cbb98204999db98a90f32b`;
      const memberCode = 'VELT-ROOT01';

      const created = await prisma.user.create({
        data: {
          memberCode,
          referralCode: walletAddress,
          email: `${walletAddress}@wallet.veltrons.io`,
          passwordHash: 'WALLET_ONLY_AUTH',
          status: 'ACTIVE',
          walletAddresses: {
            create: {
              walletAddress,
              chainId: 56,
              walletProvider: 'TOKENPOCKET',
              verificationStatus: 'VERIFIED',
              isPrimary: true,
              verifiedAt: new Date(),
            },
          },
          wallets: {
            createMany: {
              data: [
                { walletType: 'MAIN', currency: 'USDT', isSimulated: false },
                { walletType: 'SALARY_QUALIFICATION', currency: 'USDT', isSimulated: false },
              ],
            },
          },
        },
      });

      res.json({
        success: true,
        data: {
          userId: created.id,
          memberCode: created.memberCode,
          walletAddress,
          referralLink: `/app?ref=${walletAddress}`,
        },
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: {
          code: 'CREATE_ROOT_FAILED',
          message: err instanceof Error ? err.message : 'Failed to create root user',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  });

  // Developer ONLY: Toggle Test Mode (simulation deposits/withdrawals, real commissions)
  router.post('/developer/test-mode', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (req.userType !== 'DEVELOPER') {
      res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Only Developer can toggle Test Mode.',
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const enabled = Boolean((req.body as { enabled?: unknown })?.enabled);
    try {
      const current = await getActiveRuleVersion();
      const updated = await updateRuleConfig({
        config: {
          ...current.config,
          simulationOnly: enabled,
        },
        updatedBy: req.actorEmail ?? req.userType ?? 'DEVELOPER',
        note: enabled
          ? 'Developer enabled Test Mode (Simulated deposits/withdrawals)'
          : 'Developer enabled Live Mode (Real on-chain BSC USDT)',
      });
      onRulesUpdated?.(updated.version);
      res.json({
        success: true,
        data: {
          simulationOnly: updated.config.simulationOnly,
          version: updated.version,
        },
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: {
          code: 'TEST_MODE_UPDATE_FAILED',
          message: err instanceof Error ? err.message : 'Failed to toggle Test Mode',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  });

  // Developer ONLY: Clear all member/demo/simulation data for a clean launch
  router.post('/developer/clear-demo-data', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    if (req.userType !== 'DEVELOPER') {
      res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Only Developer can clear demo data.',
        },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    if (!isDatabaseConfigured()) {
      res.status(400).json({
        success: false,
        error: { code: 'DB_REQUIRED', message: 'Database connection required.' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    try {
      const summary = await prisma.$transaction(
        async (tx) => {
          const staffUsers = await tx.user.findMany({
            where: {
              userRoles: {
                some: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } },
              },
            },
            select: { id: true },
          });
          const staffIds = staffUsers.map((u) => u.id);

          const [
            incomes,
            entries,
            transactions,
            withdrawals,
            orders,
          ] = await Promise.all([
            tx.incomeRecord.deleteMany({}),
            tx.ledgerEntry.deleteMany({}),
            tx.ledgerTransaction.deleteMany({}),
            tx.withdrawalRequest.deleteMany({}),
            tx.packageOrder.deleteMany({}),
          ]);

          await tx.blockchainTransaction.deleteMany({});
          await tx.salaryCycle.deleteMany({});
          await tx.salaryQualification.deleteMany({});
          await tx.vipMembership.deleteMany({});
          await tx.diamondMembership.deleteMany({});
          await tx.notification.deleteMany({});
          await tx.memberClosure.deleteMany({});
          await tx.referral.deleteMany({});
          await tx.walletChallenge.deleteMany({});

          // Reset system pool wallets to 0, delete member wallets
          await tx.wallet.updateMany({
            where: { userId: null },
            data: { balance: 0, totalCredited: 0, totalDebited: 0 },
          });
          await tx.wallet.deleteMany({
            where: staffIds.length > 0 ? { userId: { notIn: staffIds } } : { userId: { not: null } },
          });

          const whereNonStaff = staffIds.length > 0 ? { userId: { notIn: staffIds } } : {};
          await tx.walletAddress.deleteMany({ where: whereNonStaff });
          await tx.userSession.deleteMany({ where: whereNonStaff });
          await tx.userProfile.deleteMany({ where: whereNonStaff });
          await tx.userRole.deleteMany({ where: whereNonStaff });
          await tx.auditLog.updateMany({
            where: staffIds.length > 0 ? { actorId: { notIn: staffIds } } : {},
            data: { actorId: null },
          });
          const deletedUsers = await tx.user.deleteMany({
            where: staffIds.length > 0 ? { id: { notIn: staffIds } } : {},
          });

          await tx.auditLog.create({
            data: {
              actorId: null,
              action: 'CLEAR_DEMO_DATA',
              entityType: 'SYSTEM',
              entityId: 'GLOBAL',
              details: {
                actorEmail: req.actorEmail ?? 'DEVELOPER',
                deletedUsers: deletedUsers.count,
                deletedOrders: orders.count,
                deletedIncomes: incomes.count,
                deletedWithdrawals: withdrawals.count,
                deletedLedgerTransactions: transactions.count,
                deletedLedgerEntries: entries.count,
              },
            },
          });

          return {
            deletedUsers: deletedUsers.count,
            deletedOrders: orders.count,
            deletedIncomes: incomes.count,
            deletedWithdrawals: withdrawals.count,
          };
        },
        { maxWait: 10000, timeout: 30000 }
      );

      res.json({
        success: true,
        data: summary,
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: {
          code: 'CLEAR_DEMO_FAILED',
          message: err instanceof Error ? err.message : 'Failed to clear demo data',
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

  // ------------------------------------------------------------------
  // TREASURY, MULTI-COLD WALLETS, DEPOSITS & AUTO-WITHDRAWAL CONTROLS
  // ------------------------------------------------------------------
  router.get('/treasury', async (_req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    const config = await getTreasuryConfig();
    const hotWallet = await getHotWalletStatus(config.usdtContractAddress);

    if (!isDatabaseConfigured()) {
      res.json({
        success: true,
        data: { config, hotWallet, recentDeposits: [], recentWithdrawals: [] },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const [deposits, withdrawals] = await Promise.all([
      prisma.packageOrder.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          user: {
            select: {
              id: true,
              memberCode: true,
              status: true,
              walletAddresses: { take: 1 },
              packageOrders: { where: { status: 'CONFIRMED' }, select: { amountUsdt: true } },
            },
          },
        },
      }),
      prisma.withdrawalRequest.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          user: { select: { id: true, memberCode: true } },
        },
      }),
    ]);

    res.json({
      success: true,
      data: {
        config,
        hotWallet,
        recentDeposits: deposits.map((d) => {
          const totalTopupUsdt = d.user.packageOrders.reduce((s, o) => s + Number(o.amountUsdt), 0);
          return {
            id: d.id,
            orderNumber: d.orderNumber,
            userId: d.userId,
            memberCode: d.user.memberCode,
            walletAddress: d.user.walletAddresses[0]?.walletAddress ?? '',
            isActivePackageUser: totalTopupUsdt > 0,
            userTotalTopupUsdt: totalTopupUsdt,
            amountUsdt: Number(d.amountUsdt),
            txHash: null,
            status: d.status,
            createdAt: d.createdAt.toISOString(),
          };
        }),
        recentWithdrawals: withdrawals.map((w) => ({
          id: w.id,
          userId: w.userId,
          memberCode: w.user.memberCode,
          destinationWallet: w.destinationWallet,
          amountUsdt: Number(w.amountUsdt),
          status: w.status,
          txHash: w.txHash,
          isUserBlocked: config.blockedWithdrawalUserIds.includes(w.userId),
          createdAt: w.createdAt.toISOString(),
        })),
      },
      meta: { timestamp: new Date().toISOString() },
    });
  });

  router.put('/treasury', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    try {
      const updated = await updateTreasuryConfig(req.body?.config ?? req.body, req.actorId);
      res.json({
        success: true,
        data: { config: updated },
        meta: { timestamp: new Date().toISOString() },
      });
    } catch (err) {
      if (err instanceof ZodError) {
        res.status(400).json({
          success: false,
          error: {
            code: 'TREASURY_VALIDATION_ERROR',
            message: err.issues[0]?.message ?? 'Invalid treasury configuration',
            details: err.flatten(),
          },
          meta: { timestamp: new Date().toISOString() },
        });
        return;
      }
      res.status(400).json({
        success: false,
        error: {
          code: 'TREASURY_UPDATE_FAILED',
          message: err instanceof Error ? err.message : 'Failed to update treasury config',
        },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  });

  router.post(
    '/withdrawals/:id/action',
    async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
      const action = req.body?.action;
      if (action !== 'APPROVE' && action !== 'REJECT') {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_ACTION', message: 'Action must be APPROVE or REJECT' },
          meta: { timestamp: new Date().toISOString() },
        });
        return;
      }

      if (!isDatabaseConfigured()) {
        res.status(400).json({
          success: false,
          error: { code: 'DB_REQUIRED', message: 'Database required' },
          meta: { timestamp: new Date().toISOString() },
        });
        return;
      }

      try {
        const wdId = String(req.params.id);
        const wd = await prisma.withdrawalRequest.findUnique({ where: { id: wdId } });
        if (!wd) {
          res.status(404).json({
            success: false,
            error: { code: 'NOT_FOUND', message: 'Withdrawal request not found' },
            meta: { timestamp: new Date().toISOString() },
          });
          return;
        }
        if (wd.status === 'CONFIRMED' || wd.status === 'REJECTED') {
          res.status(400).json({
            success: false,
            error: { code: 'ALREADY_FINALIZED', message: `Already ${wd.status}` },
            meta: { timestamp: new Date().toISOString() },
          });
          return;
        }

        const treasury = await getTreasuryConfig();

        if (action === 'APPROVE') {
          const activeRule = await getActiveRuleVersion();
          const payout = await executeHotWalletPayout({
            destinationWallet: wd.destinationWallet,
            amountUsdt: Number(wd.amountUsdt),
            usdtContractAddress: treasury.usdtContractAddress,
            simulationOnly: activeRule.config.simulationOnly,
          });
          const updated = await prisma.withdrawalRequest.update({
            where: { id: wd.id },
            data: {
              status: payout.status,
              txHash: payout.txHash,
              reviewedAt: new Date(),
            },
          });
          res.json({
            success: true,
            data: { id: updated.id, status: updated.status, txHash: updated.txHash },
            meta: { timestamp: new Date().toISOString() },
          });
          return;
        }

        // REJECT: mark REJECTED and refund net payout back to user's MAIN wallet
        const updated = await prisma.$transaction(async (tx) => {
          const wallets = await ensureUserWallets(tx, wd.userId);
          await postLedgerTransaction(tx, {
            eventType: 'WITHDRAWAL_REJECTED_REFUND',
            description: `Withdrawal rejected by Super Admin — refunded $${Number(wd.amountUsdt).toFixed(2)} USDT`,
            idempotencyKey: `WD-REFUND-${wd.id}`,
            postings: [
              { walletId: wallets.get('MAIN')!, direction: 'CREDIT', amount: Number(wd.amountUsdt) },
            ],
          });
          return tx.withdrawalRequest.update({
            where: { id: wd.id },
            data: { status: 'REJECTED', reviewedAt: new Date() },
          });
        });

        res.json({
          success: true,
          data: { id: updated.id, status: updated.status },
          meta: { timestamp: new Date().toISOString() },
        });
      } catch (err) {
        res.status(400).json({
          success: false,
          error: {
            code: 'WITHDRAWAL_ACTION_FAILED',
            message: err instanceof Error ? err.message : 'Action failed',
          },
          meta: { timestamp: new Date().toISOString() },
        });
      }
    }
  );

  router.post(
    '/users/:userId/withdrawal-block',
    async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
      const blocked = Boolean(req.body?.blocked);
      const updated = await toggleUserWithdrawalBlock(
        String(req.params.userId),
        blocked,
        req.actorId
      );
      res.json({
        success: true,
        data: { blockedWithdrawalUserIds: updated.blockedWithdrawalUserIds },
        meta: { timestamp: new Date().toISOString() },
      });
    }
  );

  return router;
}
