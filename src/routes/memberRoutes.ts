import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { acquireUserTransactionLock } from '../lib/dbLock';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import { requireUserType, type AuthenticatedRequest } from '../middleware/rbacMiddleware';
import { verifyBscUsdtTransaction } from '../services/bscVerificationService';
import {
  ensureSystemPoolWallets,
  ensureUserWallets,
  postLedgerTransaction,
} from '../services/ledgerService';
import { calculateWithdrawalPreview } from '../services/rewardCalculatorService';
import { getActiveRuleVersion } from '../services/ruleConfigService';
import { processSimulatedTopup } from '../services/topupService';
import type { ApiResponse } from '../types/common';

export const memberRouter = Router();

memberRouter.use(
  requireUserType(['USER', 'ACTIVE_PACKAGE_USER', 'ADMIN', 'SUPER_ADMIN'])
);

const topupBodySchema = z.object({
  amountUsdt: z.coerce.number().positive(),
  txHash: z.string().optional(),
  verifyOnChain: z.boolean().optional(),
  sponsorCode: z.string().optional(),
});

const withdrawalBodySchema = z.object({
  amountUsdt: z.coerce.number().positive(),
  destinationWallet: z.string().regex(/^0x[a-fA-F0-9]{40}$/, 'Invalid BSC wallet address'),
});

memberRouter.get('/overview', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const userId = req.actorId!;
  const activeRule = await getActiveRuleVersion();

  if (!isDatabaseConfigured()) {
    res.json({
      success: true,
      data: {
        mainWalletUsdt: 0,
        salaryWalletUsdt: 0,
        totalTopupUsdt: 0,
        directLegsCount: 0,
        totalTeamSize: 0,
        qualifiedDailySalaryUsdt: 0,
        ruleVersion: activeRule.version,
        simulationOnly: activeRule.config.simulationOnly,
        recentActivity: [],
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  const [wallets, ordersAgg, directCount, teamSize, latestSalary, recentEntries, myReferral] =
    await Promise.all([
      prisma.wallet.findMany({ where: { userId } }),
      prisma.packageOrder.aggregate({
        where: { userId, status: 'CONFIRMED' },
        _sum: { amountUsdt: true },
      }),
      prisma.referral.count({ where: { sponsorId: userId } }),
      prisma.memberClosure.count({ where: { ancestorId: userId } }),
      prisma.salaryQualification.findFirst({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.ledgerEntry.findMany({
        where: { wallet: { userId } },
        include: { ledgerTransaction: true, wallet: true },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      prisma.referral.findUnique({
        where: { userId },
        include: {
          sponsor: {
            include: { walletAddresses: { take: 1 } },
          },
        },
      }),
    ]);

  const mainWallet = wallets.find((w) => w.walletType === 'MAIN');
  const salaryWallet = wallets.find((w) => w.walletType === 'SALARY_QUALIFICATION');

  res.json({
    success: true,
    data: {
      mainWalletUsdt: Number(mainWallet?.balance ?? 0),
      salaryWalletUsdt: Number(salaryWallet?.balance ?? 0),
      totalTopupUsdt: Number(ordersAgg._sum.amountUsdt ?? 0),
      directLegsCount: directCount,
      totalTeamSize: teamSize,
      qualifiedDailySalaryUsdt: Number(latestSalary?.dailySalary ?? 0),
      sponsoredBy: myReferral?.sponsor
        ? {
            memberCode: myReferral.sponsor.memberCode,
            walletAddress:
              myReferral.sponsor.walletAddresses[0]?.walletAddress ??
              myReferral.sponsor.referralCode,
          }
        : null,
      ruleVersion: activeRule.version,
      simulationOnly: activeRule.config.simulationOnly,
      recentActivity: recentEntries.map((e) => ({
        id: e.id,
        reference: e.ledgerTransaction.reference,
        eventType: e.ledgerTransaction.eventType,
        description: e.ledgerTransaction.description,
        walletType: e.wallet.walletType,
        direction: e.direction,
        amount: Number(e.amount),
        balanceAfter: Number(e.balanceAfter),
        createdAt: e.createdAt.toISOString(),
      })),
    },
    meta: { timestamp: new Date().toISOString() },
  });
});

memberRouter.get('/network', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const userId = req.actorId!;

  if (!isDatabaseConfigured()) {
    res.json({
      success: true,
      data: { directLegs: [], levelCounts: [], totalTeamSize: 0 },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  const [directReferrals, closureRows] = await Promise.all([
    prisma.referral.findMany({
      where: { sponsorId: userId },
      include: {
        member: {
          include: {
            walletAddresses: { take: 1 },
            packageOrders: { where: { status: 'CONFIRMED' } },
          },
        },
      },
      orderBy: { joinedAt: 'asc' },
    }),
    prisma.memberClosure.findMany({
      where: { ancestorId: userId },
      select: { depth: true, descendantId: true },
    }),
  ]);

  const directLegs = await Promise.all(
    directReferrals.map(async (ref, idx) => {
      const subTeamCount = await prisma.memberClosure.count({
        where: { ancestorId: ref.member.id },
      });
      const legVolumeUsdt = ref.member.packageOrders.reduce(
        (sum, o) => sum + Number(o.amountUsdt),
        0
      );
      return {
        legNumber: idx + 1,
        userId: ref.member.id,
        memberCode: ref.member.memberCode,
        walletAddress: ref.member.walletAddresses[0]?.walletAddress ?? ref.member.referralCode,
        joinedAt: ref.joinedAt.toISOString(),
        status: ref.status,
        volumeUsdt: legVolumeUsdt,
        downlineCount: subTeamCount,
      };
    })
  );

  const levelMap = new Map<number, number>();
  for (const row of closureRows) {
    levelMap.set(row.depth, (levelMap.get(row.depth) ?? 0) + 1);
  }
  const levelCounts = Array.from(levelMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([level, count]) => ({ level, count }));

  res.json({
    success: true,
    data: {
      directLegs,
      levelCounts,
      totalTeamSize: closureRows.length,
    },
    meta: { timestamp: new Date().toISOString() },
  });
});

memberRouter.get('/earnings', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const userId = req.actorId!;
  const activeRule = await getActiveRuleVersion();

  if (!isDatabaseConfigured()) {
    res.json({
      success: true,
      data: {
        records: [],
        totalEarnedUsdt: 0,
        salarySlabs: activeRule.config.salaryCycle.slabs,
        vipClub: activeRule.config.vipClub,
        diamondClub: activeRule.config.diamondClub,
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  const [records, activeMembers] = await Promise.all([
    prisma.incomeRecord.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    }),
    prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        userRoles: { none: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } } },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        memberCode: true,
        referralCode: true,
        walletAddresses: { take: 1, select: { walletAddress: true } },
        packageOrders: { where: { status: 'CONFIRMED' }, select: { amountUsdt: true } },
      },
    }),
  ]);

  const totalEarnedUsdt = records.reduce((s, r) => s + Number(r.netMainAmount), 0);

  const myIndex = activeMembers.findIndex((m) => m.id === userId);
  const upCount = activeRule.config.globalTeam.uplineLevels;
  const downCount = activeRule.config.globalTeam.downlineLevels;
  const sysPct = activeRule.config.topupSplit.systemDistributionPct / 100;
  const perSeatPct = activeRule.config.globalTeam.ratePerLevelPct / 100;

  const globalSeats =
    myIndex === -1
      ? []
      : activeMembers
          .slice(Math.max(0, myIndex - upCount), myIndex + downCount + 1)
          .map((m, sliceIdx) => {
            const actualIdx = Math.max(0, myIndex - upCount) + sliceIdx;
            const offset = actualIdx - myIndex;
            const totalTopupUsdt = m.packageOrders.reduce(
              (sum, o) => sum + Number(o.amountUsdt),
              0
            );
            const earnedFromSeatUsdt =
              offset === 0
                ? 0
                : Math.round(totalTopupUsdt * sysPct * perSeatPct * 100) / 100;
            return {
              offset,
              seatNumber: actualIdx + 1,
              memberCode: m.memberCode,
              walletAddress: m.walletAddresses[0]?.walletAddress ?? m.referralCode,
              totalTopupUsdt,
              earnedFromSeatUsdt,
              isYou: offset === 0,
            };
          });

  res.json({
    success: true,
    data: {
      records: records.map((r) => ({
        id: r.id,
        incomeType: r.incomeType,
        grossAmount: Number(r.grossAmount),
        netMainAmount: Number(r.netMainAmount),
        isSimulated: r.isSimulated,
        createdAt: r.createdAt.toISOString(),
      })),
      totalEarnedUsdt,
      globalSeats,
      globalConfig: activeRule.config.globalTeam,
      levelConfig: activeRule.config.levelIncome,
      salarySlabs: activeRule.config.salaryCycle.slabs,
      vipClub: activeRule.config.vipClub,
      diamondClub: activeRule.config.diamondClub,
    },
    meta: { timestamp: new Date().toISOString() },
  });
});

memberRouter.post('/topup', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const parsed = topupBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Invalid top-up amount' },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  try {
    if (parsed.data.verifyOnChain && parsed.data.txHash) {
      const bscCheck = await verifyBscUsdtTransaction({
        txHash: parsed.data.txHash,
        expectedRecipient: process.env.BODH_TREASURY_ADDRESS || undefined,
        expectedTokenContract: process.env.USDT_BEP20_CONTRACT_ADDRESS || undefined,
      });
      if (!bscCheck.verified) {
        res.status(400).json({
          success: false,
          error: {
            code: 'ONCHAIN_VERIFICATION_FAILED',
            message: bscCheck.reason ?? `Transaction status: ${bscCheck.status}`,
          },
          meta: { timestamp: new Date().toISOString() },
        });
        return;
      }
    }

    const result = await processSimulatedTopup({
      userId: req.actorId!,
      amountUsdt: parsed.data.amountUsdt,
      txHash: parsed.data.txHash,
      sponsorCode: parsed.data.sponsorCode,
    });

    res.json({
      success: true,
      data: result,
      meta: { timestamp: new Date().toISOString() },
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: {
        code: 'TOPUP_FAILED',
        message: err instanceof Error ? err.message : 'Top-up failed',
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
});

memberRouter.get('/withdrawals', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const userId = req.actorId!;
  const activeRule = await getActiveRuleVersion();

  if (!isDatabaseConfigured()) {
    res.json({
      success: true,
      data: {
        minWithdrawalUsdt: activeRule.config.general.minWithdrawalUsdt,
        withdrawalCommissionPct: activeRule.config.general.withdrawalCommissionPct,
        withdrawalPayoutPct: activeRule.config.general.withdrawalPayoutPct,
        withdrawalReinvestPct: activeRule.config.general.withdrawalReinvestPct,
        requests: [],
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  const requests = await prisma.withdrawalRequest.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 25,
  });

  res.json({
    success: true,
    data: {
      minWithdrawalUsdt: activeRule.config.general.minWithdrawalUsdt,
      withdrawalCommissionPct: activeRule.config.general.withdrawalCommissionPct,
      withdrawalPayoutPct: activeRule.config.general.withdrawalPayoutPct,
      withdrawalReinvestPct: activeRule.config.general.withdrawalReinvestPct,
      requests: requests.map((r) => ({
        id: r.id,
        destinationWallet: r.destinationWallet,
        amountUsdt: Number(r.amountUsdt),
        feeUsdt: Number(r.feeUsdt),
        status: r.status,
        txHash: r.txHash,
        createdAt: r.createdAt.toISOString(),
      })),
    },
    meta: { timestamp: new Date().toISOString() },
  });
});

memberRouter.post('/withdrawals', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const parsed = withdrawalBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: parsed.error.issues[0]?.message ?? 'Invalid withdrawal request',
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  const { config } = await getActiveRuleVersion();
  const preview = calculateWithdrawalPreview(parsed.data.amountUsdt, config);
  if (!preview.eligible) {
    res.status(400).json({
      success: false,
      error: {
        code: 'MIN_WITHDRAWAL_NOT_MET',
        message: `Minimum withdrawal is $${config.general.minWithdrawalUsdt} USDT`,
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  if (!isDatabaseConfigured()) {
    res.status(400).json({
      success: false,
      error: { code: 'DB_REQUIRED', message: 'Database required for withdrawals' },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      await acquireUserTransactionLock(tx, req.actorId!);
      const wallets = await ensureUserWallets(tx, req.actorId!);
      const mainWalletId = wallets.get('MAIN')!;
      const mainWallet = await tx.wallet.findUniqueOrThrow({ where: { id: mainWalletId } });

      if (Number(mainWallet.balance) < parsed.data.amountUsdt) {
        throw new Error('INSUFFICIENT_MAIN_WALLET_BALANCE');
      }

      const idempotencyKey = `WD-${req.actorId}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      await postLedgerTransaction(tx, {
        eventType: 'WITHDRAWAL_REQUEST',
        description: `Withdrawal $${parsed.data.amountUsdt} USDT (${preview.payoutPct}% payout $${preview.netPayoutUsdt} / ${preview.reinvestPct}% reinvest $${preview.reinvestUsdt})`,
        idempotencyKey,
        isSimulated: config.simulationOnly,
        postings: [
          { walletId: mainWalletId, direction: 'DEBIT', amount: parsed.data.amountUsdt },
        ],
      });

      if (preview.reinvestSplit && preview.reinvestUsdt > 0) {
        const systemWallets = await ensureSystemPoolWallets(tx);
        await postLedgerTransaction(tx, {
          eventType: 'WITHDRAWAL_REINVEST_40_60',
          description: `Auto-reinvest $${preview.reinvestUsdt} USDT (${config.topupSplit.salaryWalletPct}% Salary / ${config.topupSplit.systemDistributionPct}% System)`,
          idempotencyKey: `${idempotencyKey}-REINVEST`,
          isSimulated: config.simulationOnly,
          postings: [
            {
              walletId: wallets.get('SALARY_QUALIFICATION')!,
              direction: 'CREDIT',
              amount: preview.reinvestSplit.salaryWallet,
            },
            {
              walletId: systemWallets.get('MATCHING_POOL')!,
              direction: 'CREDIT',
              amount: preview.reinvestSplit.pools.matching,
            },
            {
              walletId: systemWallets.get('GLOBAL_TEAM_POOL')!,
              direction: 'CREDIT',
              amount: preview.reinvestSplit.pools.globalTeam,
            },
            {
              walletId: systemWallets.get('LEVEL_INCOME_POOL')!,
              direction: 'CREDIT',
              amount: preview.reinvestSplit.pools.levelIncome,
            },
            {
              walletId: systemWallets.get('VIP_POOL')!,
              direction: 'CREDIT',
              amount: preview.reinvestSplit.pools.vipPool,
            },
            {
              walletId: systemWallets.get('DIAMOND_POOL')!,
              direction: 'CREDIT',
              amount: preview.reinvestSplit.pools.diamondPool,
            },
          ],
        });
      }

      return tx.withdrawalRequest.create({
        data: {
          userId: req.actorId!,
          destinationWallet: parsed.data.destinationWallet.toLowerCase(),
          chainId: 56,
          amountUsdt: preview.netPayoutUsdt,
          feeUsdt: preview.commissionUsdt,
          status: 'REQUESTED',
          idempotencyKey,
        },
      });
    });

    res.json({
      success: true,
      data: {
        id: created.id,
        requestedUsdt: preview.requestedUsdt,
        netPayoutUsdt: preview.netPayoutUsdt,
        reinvestUsdt: preview.reinvestUsdt,
        reinvestSplit: preview.reinvestSplit,
        feeUsdt: Number(created.feeUsdt),
        status: created.status,
      },
      meta: { timestamp: new Date().toISOString() },
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: {
        code: err instanceof Error ? err.message : 'WITHDRAWAL_FAILED',
        message: 'Could not process withdrawal request',
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
});
