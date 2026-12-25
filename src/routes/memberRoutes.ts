import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { acquireUserTransactionLock } from '../lib/dbLock';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import { requireUserType, type AuthenticatedRequest } from '../middleware/rbacMiddleware';
import { emitAdminUpdate, emitUserUpdate, emitUsersUpdate } from '../lib/realtime';
import { verifyBscUsdtTransaction } from '../services/bscVerificationService';
import {
  ensureSystemPoolWallets,
  ensureUserWallets,
  postLedgerTransaction,
} from '../services/ledgerService';
import { calculateWithdrawalPreview } from '../services/rewardCalculatorService';
import { getActiveRuleVersion } from '../services/ruleConfigService';
import { distributeInstantTeamIncome, processSimulatedTopup } from '../services/topupService';
import { executeHotWalletPayout, getTreasuryConfig } from '../services/treasuryService';
import {
  computeSubtreeVolumeWithinDepth,
  MAX_MATCHING_TREE_DEPTH,
} from '../services/matchingEngineService';
import { escapeHtml, maskWallet, sendAdminAlert } from '../services/telegramService';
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

  if (!isDatabaseConfigured() || userId.startsWith('UNREGISTERED:')) {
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

  const [
    wallets,
    ordersAgg,
    directCount,
    teamSize,
    latestSalary,
    recentEntries,
    recentTopups,
    myReferral,
    vipMembership,
    diamondMembership,
    firstConfirmedOrder,
  ] = await Promise.all([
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
        take: 1000,
      }),
      prisma.packageOrder.findMany({
        where: { userId },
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
      prisma.vipMembership.findFirst({
        where: { userId, status: 'QUALIFIED' },
        orderBy: { vipLevel: 'desc' },
      }),
      prisma.diamondMembership.findFirst({
        where: { userId, status: 'QUALIFIED' },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.packageOrder.findFirst({
        where: { userId, status: 'CONFIRMED' },
        orderBy: { confirmedAt: 'asc' },
        select: { confirmedAt: true, createdAt: true },
      }),
    ]);

  const mainWallet = wallets.find((w) => w.walletType === 'MAIN');
  const salaryWallet = wallets.find((w) => w.walletType === 'SALARY_QUALIFICATION');
  const firstActivatedDate =
    firstConfirmedOrder?.confirmedAt ?? firstConfirmedOrder?.createdAt ?? null;
  const activeDayNumber = firstActivatedDate
    ? Math.max(1, Math.floor((Date.now() - firstActivatedDate.getTime()) / 86_400_000) + 1)
    : 1;

  res.json({
    success: true,
    data: {
      mainWalletUsdt: Number(mainWallet?.balance ?? 0),
      salaryWalletUsdt: Number(salaryWallet?.balance ?? 0),
      totalTopupUsdt: Number(ordersAgg._sum.amountUsdt ?? 0),
      directLegsCount: directCount,
      totalTeamSize: teamSize,
      qualifiedDailySalaryUsdt: Number(latestSalary?.dailySalary ?? 0),
      vipLevel: vipMembership?.vipLevel ?? 0,
      diamondTier: diamondMembership?.diamondTier ?? null,
      activatedAt: firstActivatedDate ? firstActivatedDate.toISOString() : null,
      activeDayNumber,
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
      recentTopups: recentTopups.map((t) => ({
        id: t.id,
        orderNumber: t.orderNumber,
        amountUsdt: Number(t.amountUsdt),
        status: t.status,
        createdAt: t.createdAt.toISOString(),
      })),
    },
    meta: { timestamp: new Date().toISOString() },
  });
});

memberRouter.get('/network', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const userId = req.actorId!;

  if (!isDatabaseConfigured() || userId.startsWith('UNREGISTERED:')) {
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
            vipMemberships: { where: { status: 'QUALIFIED' }, orderBy: { vipLevel: 'desc' }, take: 1 },
            diamondMemberships: { where: { status: 'QUALIFIED' }, orderBy: { createdAt: 'desc' }, take: 1 },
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
        vipLevel: ref.member.vipMemberships[0]?.vipLevel ?? 0,
        diamondTier: ref.member.diamondMemberships[0]?.diamondTier ?? null,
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

  if (!isDatabaseConfigured() || userId.startsWith('UNREGISTERED:')) {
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

  const [records, globalTeamRecords, activeMembers, matchingLegRows, allReferrals] = await Promise.all([
    prisma.incomeRecord.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 250,
    }),
    prisma.incomeRecord.findMany({
      where: { userId, incomeType: 'GLOBAL_TEAM' },
      select: { netMainAmount: true, metadata: true },
    }),
    prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        packageOrders: { some: { status: 'CONFIRMED' } },
        userRoles: { none: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } } },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        memberCode: true,
        referralCode: true,
        walletAddresses: { take: 1, select: { walletAddress: true } },
        packageOrders: { where: { status: 'CONFIRMED' }, select: { id: true, amountUsdt: true } },
        withdrawalRequests: {
          where: { status: { not: 'REJECTED' } },
          select: { amountUsdt: true },
        },
        vipMemberships: { where: { status: 'QUALIFIED' }, orderBy: { vipLevel: 'desc' }, take: 1 },
        diamondMemberships: { where: { status: 'QUALIFIED' }, orderBy: { createdAt: 'desc' }, take: 1 },
      },
    }),
    prisma.matchingLegBalance.findMany({
      where: { userId },
      include: { legUser: { select: { memberCode: true } } },
      orderBy: { carryForwardUsdt: 'desc' },
    }),
    prisma.referral.findMany({
      select: { userId: true, sponsorId: true },
    }),
  ]);

  const totalEarnedUsdt = records.reduce((s, r) => s + Number(r.netMainAmount), 0);

  const orderToUserMap = new Map<string, string>();
  for (const m of activeMembers) {
    for (const o of m.packageOrders) {
      orderToUserMap.set(o.id, m.id);
    }
  }

  const earnedFromUserMap = new Map<string, number>();
  for (const rec of globalTeamRecords) {
    const meta = rec.metadata as Record<string, unknown> | null;
    const fromUserId =
      typeof meta?.fromUserId === 'string'
        ? meta.fromUserId
        : typeof meta?.orderId === 'string'
          ? (orderToUserMap.get(meta.orderId) ?? null)
          : null;
    if (fromUserId) {
      earnedFromUserMap.set(
        fromUserId,
        Math.round(((earnedFromUserMap.get(fromUserId) ?? 0) + Number(rec.netMainAmount)) * 100) /
          100
      );
    }
  }

  const myIndex = activeMembers.findIndex((m) => m.id === userId);
  const upCount = activeRule.config.globalTeam.uplineLevels;
  const downCount = activeRule.config.globalTeam.downlineLevels;
  const payoutRatio = Math.max(0.01, (activeRule.config.general.withdrawalPayoutPct || 50) / 100);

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
            const totalWithdrawnUsdt =
              Math.round(
                m.withdrawalRequests.reduce(
                  (sum, w) => sum + Number(w.amountUsdt) / payoutRatio,
                  0
                ) * 100
              ) / 100;
            const earnedFromSeatUsdt = offset === 0 ? 0 : (earnedFromUserMap.get(m.id) ?? 0);
            return {
              offset,
              seatNumber: actualIdx + 1,
              memberCode: m.memberCode,
              walletAddress: m.walletAddresses[0]?.walletAddress ?? m.referralCode,
              totalTopupUsdt,
              totalWithdrawnUsdt,
              earnedFromSeatUsdt,
              vipLevel: m.vipMemberships[0]?.vipLevel ?? 0,
              diamondTier: m.diamondMemberships[0]?.diamondTier ?? null,
              isYou: offset === 0,
            };
          });

  // Build tree & member volume maps to compute real 20-level volume per direct leg
  const childrenMap = new Map<string, string[]>();
  for (const ref of allReferrals) {
    if (!ref.sponsorId) continue;
    const arr = childrenMap.get(ref.sponsorId) ?? [];
    arr.push(ref.userId);
    childrenMap.set(ref.sponsorId, arr);
  }
  const memberVolMap = new Map<string, number>();
  const memberCodeMap = new Map<string, string>();
  for (const m of activeMembers) {
    memberCodeMap.set(m.id, m.memberCode);
    const totalTopup = m.packageOrders.reduce((sum, o) => sum + Number(o.amountUsdt), 0);
    memberVolMap.set(m.id, Math.round((totalTopup + Number.EPSILON) * 100) / 100);
  }
  const myDirectLegIds = Array.from(
    new Set([...(childrenMap.get(userId) ?? []), ...matchingLegRows.map((r) => r.legUserId)])
  );
  const legById = new Map(matchingLegRows.map((r) => [r.legUserId, r]));
  const computedMatchingLegs = myDirectLegIds
    .map((legId) => {
      const row = legById.get(legId);
      const vol20 = computeSubtreeVolumeWithinDepth(
        legId,
        childrenMap,
        memberVolMap,
        MAX_MATCHING_TREE_DEPTH
      );
      return {
        legUserId: legId,
        memberCode: row?.legUser?.memberCode ?? memberCodeMap.get(legId) ?? 'MEMBER',
        carryForwardUsdt: Number(row?.carryForwardUsdt ?? 0),
        lastSettledDateKey: row?.lastSettledDateKey ?? null,
        teamVolume20Usdt: vol20,
        isPowerLeg: false,
      };
    })
    .sort((a, b) => b.teamVolume20Usdt - a.teamVolume20Usdt || b.carryForwardUsdt - a.carryForwardUsdt);
  if (computedMatchingLegs.length > 0 && (computedMatchingLegs[0].teamVolume20Usdt > 0 || computedMatchingLegs[0].carryForwardUsdt > 0)) {
    computedMatchingLegs[0].isPowerLeg = true;
  }

  res.json({
    success: true,
    data: {
      records: records.map((r) => ({
        id: r.id,
        incomeType: r.incomeType,
        grossAmount: Number(r.grossAmount),
        netMainAmount: Number(r.netMainAmount),
        isSimulated: r.isSimulated,
        metadata: r.metadata ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
      totalEarnedUsdt,
      globalSeats,
      matchingLegs: computedMatchingLegs,
      maxMatchingPointValueUsdt: 0.5,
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
    const [activeRule, treasury] = await Promise.all([
      getActiveRuleVersion(),
      getTreasuryConfig(),
    ]);
    const isTestMode = activeRule.config.simulationOnly;
    const txHash = parsed.data.txHash?.trim();

    if (!isTestMode) {
      if (!txHash || !/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
        res.status(400).json({
          success: false,
          error: {
            code: 'ONCHAIN_TX_REQUIRED',
            message: 'Live Mode requires a confirmed BEP-20 USDT transaction hash.',
          },
          meta: { timestamp: new Date().toISOString() },
        });
        return;
      }

      if (isDatabaseConfigured()) {
        const existingTx = await prisma.blockchainTransaction.findFirst({
          where: { txHash },
          select: { id: true },
        });
        if (existingTx) {
          res.status(400).json({
            success: false,
            error: {
              code: 'DUPLICATE_TX_HASH',
              message: 'This blockchain transaction hash has already been used.',
            },
            meta: { timestamp: new Date().toISOString() },
          });
          return;
        }
      }

      const expectedRecipient =
        treasury.depositMode === 'MULTI_WALLET_SPLIT' && treasury.routerContractAddress
          ? treasury.routerContractAddress
          : treasury.directCompanyWallet;

      const bscCheck = await verifyBscUsdtTransaction({
        txHash,
        expectedRecipient,
        expectedTokenContract: treasury.usdtContractAddress,
        minAmountUsdt: parsed.data.amountUsdt,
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
    } else if (parsed.data.verifyOnChain && txHash) {
      const bscCheck = await verifyBscUsdtTransaction({
        txHash,
        expectedRecipient: process.env.BODH_TREASURY_ADDRESS || treasury.directCompanyWallet,
        expectedTokenContract: process.env.USDT_BEP20_CONTRACT_ADDRESS || treasury.usdtContractAddress,
        minAmountUsdt: parsed.data.amountUsdt,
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
      txHash,
      sponsorCode: parsed.data.sponsorCode,
      walletAddress: req.walletAddress,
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

memberRouter.get('/deposit-config', async (_req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const [treasury, activeRule] = await Promise.all([
    getTreasuryConfig(),
    getActiveRuleVersion(),
  ]);
  res.json({
    success: true,
    data: {
      simulationOnly: activeRule.config.simulationOnly,
      depositMode: treasury.depositMode,
      directCompanyWallet: treasury.directCompanyWallet,
      routerContractAddress: treasury.routerContractAddress,
      usdtContractAddress: treasury.usdtContractAddress,
      splitWallets: treasury.splitWallets.filter((w) => w.isActive),
      withdrawalMode: treasury.withdrawalMode,
    },
    meta: { timestamp: new Date().toISOString() },
  });
});

memberRouter.get('/withdrawals', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const userId = req.actorId!;
  const activeRule = await getActiveRuleVersion();

  if (!isDatabaseConfigured() || userId.startsWith('UNREGISTERED:')) {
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

  const [requests, treasury] = await Promise.all([
    prisma.withdrawalRequest.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 25,
    }),
    getTreasuryConfig(),
  ]);

  res.json({
    success: true,
    data: {
      minWithdrawalUsdt: activeRule.config.general.minWithdrawalUsdt,
      maxWithdrawalUsdt: treasury.maxAutoSingleWithdrawalUsdt,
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

  const [{ config }, treasury] = await Promise.all([getActiveRuleVersion(), getTreasuryConfig()]);
  if (treasury.withdrawalMode === 'PAUSED') {
    res.status(403).json({
      success: false,
      error: {
        code: 'WITHDRAWALS_PAUSED',
        message: 'Withdrawals are temporarily paused by administration.',
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }
  if (treasury.blockedWithdrawalUserIds.includes(req.actorId!)) {
    res.status(403).json({
      success: false,
      error: {
        code: 'USER_WITHDRAWAL_BLOCKED',
        message: 'Withdrawals are currently restricted for this account.',
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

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

  if (parsed.data.amountUsdt > treasury.maxAutoSingleWithdrawalUsdt) {
    res.status(400).json({
      success: false,
      error: {
        code: 'MAX_WITHDRAWAL_EXCEEDED',
        message: `Maximum single withdrawal is $${treasury.maxAutoSingleWithdrawalUsdt} USDT.`,
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  if (!isDatabaseConfigured() || req.actorId!.startsWith('UNREGISTERED:')) {
    res.status(400).json({
      success: false,
      error: {
        code: 'ACCOUNT_NOT_ACTIVATED',
        message: 'Please complete your first package top-up to activate your account.',
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      await acquireUserTransactionLock(tx, req.actorId!);

      // Prevent accidental duplicate clicks within 15 seconds
      const recentDup = await tx.withdrawalRequest.findFirst({
        where: {
          userId: req.actorId!,
          createdAt: { gte: new Date(Date.now() - 15_000) },
        },
        select: { id: true },
      });
      if (recentDup) {
        throw new Error('Please wait 15 seconds before submitting another withdrawal.');
      }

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
        const [systemWallets, ruleRow] = await Promise.all([
          ensureSystemPoolWallets(tx),
          tx.rewardRuleVersion.findFirst({ orderBy: { versionNumber: 'desc' } }),
        ]);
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

        await distributeInstantTeamIncome(tx, {
          userId: req.actorId!,
          sourceKey: idempotencyKey,
          sourceLabel: `Withdrawal Reinvest ($${preview.reinvestUsdt})`,
          systemPoolAmount: preview.reinvestSplit.systemPool,
          globalPoolWalletId: systemWallets.get('GLOBAL_TEAM_POOL')!,
          ruleVersionId: ruleRow?.id,
          config,
          metadata: { withdrawalIdempotencyKey: idempotencyKey },
        });
      }

      const startOfDay = new Date();
      startOfDay.setUTCHours(0, 0, 0, 0);
      const todayAgg = await tx.withdrawalRequest.aggregate({
        where: { createdAt: { gte: startOfDay }, status: { not: 'REJECTED' } },
        _sum: { amountUsdt: true },
      });
      const todayOutflow = Number(todayAgg._sum.amountUsdt ?? 0);
      const shouldHold =
        treasury.withdrawalMode === 'HOLD_ALL' ||
        preview.netPayoutUsdt > treasury.maxAutoSingleWithdrawalUsdt ||
        todayOutflow + preview.netPayoutUsdt > treasury.maxAutoDailyWithdrawalUsdt;

      return tx.withdrawalRequest.create({
        data: {
          userId: req.actorId!,
          destinationWallet: parsed.data.destinationWallet.toLowerCase(),
          chainId: 56,
          amountUsdt: preview.netPayoutUsdt,
          feeUsdt: preview.commissionUsdt,
          status: shouldHold ? 'UNDER_REVIEW' : 'REQUESTED',
          idempotencyKey,
        },
      });
    }, { maxWait: 10000, timeout: 20000 });

    let finalStatus = created.status;
    let finalTxHash = created.txHash;

    // 100% Auto Mode: broadcast BEP-20 USDT from Hot Wallet when not held
    if (created.status === 'REQUESTED') {
      try {
        const payout = await executeHotWalletPayout({
          destinationWallet: created.destinationWallet,
          amountUsdt: Number(created.amountUsdt),
          usdtContractAddress: treasury.usdtContractAddress,
          simulationOnly: config.simulationOnly,
        });
        const updated = await prisma.withdrawalRequest.update({
          where: { id: created.id },
          data: { status: payout.status, txHash: payout.txHash },
        });
        finalStatus = updated.status;
        finalTxHash = updated.txHash;
      } catch {
        // Keep REQUESTED/UNDER_REVIEW if RPC broadcast fails so Super Admin can retry
        const held = await prisma.withdrawalRequest.update({
          where: { id: created.id },
          data: { status: 'UNDER_REVIEW' },
        });
        finalStatus = held.status;
      }
    }

    // Emit realtime updates to user, uplines (reinvest commissions), and admins
    emitUserUpdate(req.actorId!, 'withdrawal:updated', {
      id: created.id,
      status: finalStatus,
      amountUsdt: preview.requestedUsdt,
      netPayoutUsdt: preview.netPayoutUsdt,
      reinvestUsdt: preview.reinvestUsdt,
    });
    if (preview.reinvestUsdt > 0) {
      const ancestors = await prisma.memberClosure.findMany({
        where: { descendantId: req.actorId! },
        select: { ancestorId: true },
      });
      emitUsersUpdate(
        [req.actorId!, ...ancestors.map((a) => a.ancestorId)],
        'income:credited',
        { source: 'WITHDRAWAL_REINVEST', amountUsdt: preview.reinvestUsdt }
      );
    }
    emitAdminUpdate('dashboard:refresh', {
      reason: 'WITHDRAWAL_CREATED',
      withdrawalId: created.id,
    });

    const isUrgent = finalStatus === 'UNDER_REVIEW';
    sendAdminAlert(
      [
        isUrgent
          ? '<b>URGENT: Withdrawal UNDER_REVIEW</b>'
          : '<b>Withdrawal Request Processed</b>',
        `• Request ID: <code>${escapeHtml(created.id)}</code>`,
        `• Requested: <b>$${preview.requestedUsdt.toFixed(2)} USDT</b>`,
        `• Net Payout: <b>$${preview.netPayoutUsdt.toFixed(2)} USDT</b> | Reinvest: $${preview.reinvestUsdt.toFixed(2)}`,
        `• To Wallet: <code>${escapeHtml(maskWallet(created.destinationWallet))}</code>`,
        `• Status: <b>${escapeHtml(finalStatus)}</b>`,
        finalTxHash ? `• TxHash: <code>${escapeHtml(finalTxHash.slice(0, 14))}...${escapeHtml(finalTxHash.slice(-6))}</code>` : '',
      ]
        .filter(Boolean)
        .join('\n')
    );

    res.json({
      success: true,
      data: {
        id: created.id,
        requestedUsdt: preview.requestedUsdt,
        netPayoutUsdt: preview.netPayoutUsdt,
        reinvestUsdt: preview.reinvestUsdt,
        reinvestSplit: preview.reinvestSplit,
        feeUsdt: Number(created.feeUsdt),
        status: finalStatus,
        txHash: finalTxHash,
      },
      meta: { timestamp: new Date().toISOString() },
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'WITHDRAWAL_FAILED';
    res.status(400).json({
      success: false,
      error: {
        code: rawMsg,
        message:
          rawMsg === 'INSUFFICIENT_MAIN_WALLET_BALANCE'
            ? 'Insufficient Withdrawal Wallet balance.'
            : rawMsg,
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
});
