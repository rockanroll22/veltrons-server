import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { acquireUserTransactionLock } from '../lib/dbLock';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import { emitAdminUpdate, emitUserUpdate, emitUsersUpdate } from '../lib/realtime';
import type { BodhDynamicRuleConfig } from '../types/rules';
import {
  applyDailyCapAndExcess,
  calculateTopupSplit,
} from './rewardCalculatorService';
import {
  ensureSystemPoolWallets,
  ensureUserWallets,
  postLedgerTransaction,
} from './ledgerService';
import { getActiveRuleVersion } from './ruleConfigService';
import { signAuthToken } from './jwtService';
import { escapeHtml, maskWallet, sendAdminAlert, sendChannelPost } from './telegramService';

/**
 * Distributes instant L1-L9 Level Income and Global Team (15 Up + 15 Down)
 * payouts from a 60% system pool allocation (used by both top-ups and 50% withdrawal reinvests).
 */
export async function distributeInstantTeamIncome(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    sourceKey: string;
    sourceLabel: string;
    systemPoolAmount: number;
    globalPoolWalletId: string;
    ruleVersionId?: string;
    config: BodhDynamicRuleConfig;
    metadata?: Record<string, unknown>;
  }
): Promise<{
  levelCommissionsPosted: number;
  globalSeatsCredited: number;
  globalTeamPaid: number;
}> {
  const { config } = params;
  const uplines = await tx.memberClosure.findMany({
    where: {
      descendantId: params.userId,
      depth: { gte: 1, lte: 9 },
    },
    orderBy: { depth: 'asc' },
  });

  let levelCommissionsPosted = 0;
  for (const link of uplines) {
    const levelCfg = config.levelIncome.levels.find((l) => l.level === link.depth);
    if (!levelCfg || levelCfg.ratePct <= 0) continue;

    const directCount = await tx.referral.count({
      where: { sponsorId: link.ancestorId },
    });
    const maxUnlocked =
      directCount >= 3
        ? config.levelIncome.directLegUnlock.threeLegsMaxLevel
        : directCount >= 2
          ? config.levelIncome.directLegUnlock.twoLegsMaxLevel
          : directCount >= 1
            ? config.levelIncome.directLegUnlock.oneLegMaxLevel
            : 0;

    if (link.depth > maxUnlocked) continue;

    const grossLevel =
      Math.round(((params.systemPoolAmount * levelCfg.ratePct) / 100) * 100) / 100;
    if (grossLevel <= 0) continue;

    const capped = applyDailyCapAndExcess(
      grossLevel,
      config.general.normalDailyMainWalletCapUsdt,
      config
    );

    const sponsorWallets = await ensureUserWallets(tx, link.ancestorId);
    await postLedgerTransaction(tx, {
      eventType: 'LEVEL_INCOME',
      description: `L${link.depth} Level Income (${levelCfg.ratePct}% of $${params.systemPoolAmount.toFixed(2)}) · ${params.sourceLabel}`,
      idempotencyKey: `${params.sourceKey}-L${link.depth}-${link.ancestorId}`,
      ruleVersionId: params.ruleVersionId,
      isSimulated: config.simulationOnly,
      postings: [
        {
          walletId: sponsorWallets.get('MAIN')!,
          direction: 'CREDIT',
          amount: capped.mainWalletCredit,
        },
      ],
    });

    if (params.ruleVersionId) {
      await tx.incomeRecord.create({
        data: {
          userId: link.ancestorId,
          ruleVersionId: params.ruleVersionId,
          incomeType: `LEVEL_L${link.depth}`,
          grossAmount: grossLevel,
          netMainAmount: capped.mainWalletCredit,
          isSimulated: config.simulationOnly,
          metadata: { fromUserId: params.userId, ...(params.metadata ?? {}) } as Prisma.InputJsonValue,
        },
      });
    }
    levelCommissionsPosted += 1;
  }

  let globalTeamPaid = 0;
  let globalSeatsCredited = 0;
  const perSeat =
    Math.round(((params.systemPoolAmount * config.globalTeam.ratePerLevelPct) / 100) * 100) / 100;
  const globalPoolWallet = await tx.wallet.findUniqueOrThrow({
    where: { id: params.globalPoolWalletId },
  });
  let availableGlobalPool = Number(globalPoolWallet.balance);

  if (perSeat > 0 && availableGlobalPool >= perSeat) {
    const activeMembers = await tx.user.findMany({
      where: {
        status: 'ACTIVE',
        packageOrders: { some: { status: 'CONFIRMED' } },
        userRoles: {
          none: {
            role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const userIdx = activeMembers.findIndex((m) => m.id === params.userId);
    if (userIdx !== -1) {
      const seatTargets: string[] = [];
      for (let up = 1; up <= config.globalTeam.uplineLevels; up++) {
        const target = activeMembers[userIdx - up];
        if (target) seatTargets.push(target.id);
      }
      for (let down = 1; down <= config.globalTeam.downlineLevels; down++) {
        const target = activeMembers[userIdx + down];
        if (target) seatTargets.push(target.id);
      }

      for (const seatUserId of seatTargets) {
        if (seatUserId === params.userId || availableGlobalPool < perSeat) continue;
        const capped = applyDailyCapAndExcess(
          perSeat,
          config.general.normalDailyMainWalletCapUsdt,
          config
        );
        if (capped.mainWalletCredit <= 0) continue;

        const seatWallets = await ensureUserWallets(tx, seatUserId);
        await postLedgerTransaction(tx, {
          eventType: 'GLOBAL_TEAM_INCOME',
          description: `Global Team (15+15) instant payout · ${params.sourceLabel}`,
          idempotencyKey: `GLOBAL-TEAM-${params.sourceKey}-${seatUserId}`,
          ruleVersionId: params.ruleVersionId,
          isSimulated: config.simulationOnly,
          postings: [
            {
              walletId: params.globalPoolWalletId,
              direction: 'DEBIT',
              amount: capped.mainWalletCredit,
            },
            {
              walletId: seatWallets.get('MAIN')!,
              direction: 'CREDIT',
              amount: capped.mainWalletCredit,
            },
          ],
        });

        if (params.ruleVersionId) {
          await tx.incomeRecord.create({
            data: {
              userId: seatUserId,
              ruleVersionId: params.ruleVersionId,
              incomeType: 'GLOBAL_TEAM',
              grossAmount: perSeat,
              netMainAmount: capped.mainWalletCredit,
              isSimulated: config.simulationOnly,
              metadata: { fromUserId: params.userId, ...(params.metadata ?? {}) } as Prisma.InputJsonValue,
            },
          });
        }

        availableGlobalPool =
          Math.round((availableGlobalPool - capped.mainWalletCredit) * 100) / 100;
        globalTeamPaid = Math.round((globalTeamPaid + capped.mainWalletCredit) * 100) / 100;
        globalSeatsCredited += 1;
      }
    }
  }

  return { levelCommissionsPosted, globalSeatsCredited, globalTeamPaid };
}

export async function claimReservedDownlineGlobalIncome(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    globalPoolWalletId: string;
    ruleVersionId?: string;
    config: BodhDynamicRuleConfig;
  }
) {
  const { config } = params;
  const activeMembers = await tx.user.findMany({
    where: {
      status: 'ACTIVE',
      packageOrders: { some: { status: 'CONFIRMED' } },
      userRoles: {
        none: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } },
      },
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });

  const userIdx = activeMembers.findIndex((m) => m.id === params.userId);
  if (userIdx <= 0) return { claimedSeats: 0, claimedUsdt: 0 };

  // Any active user within 15 seats above this user reserved 15 downline seats on their deposits
  const uplineIds: string[] = [];
  for (let up = 1; up <= config.globalTeam.uplineLevels; up++) {
    const target = activeMembers[userIdx - up];
    if (target && target.id !== params.userId) uplineIds.push(target.id);
  }
  if (uplineIds.length === 0) return { claimedSeats: 0, claimedUsdt: 0 };

  const [uplineOrders, globalPoolWallet, myWallets] = await Promise.all([
    tx.packageOrder.findMany({
      where: { userId: { in: uplineIds }, status: 'CONFIRMED' },
      orderBy: { createdAt: 'asc' },
      select: { id: true, userId: true, orderNumber: true, amountUsdt: true },
    }),
    tx.wallet.findUniqueOrThrow({ where: { id: params.globalPoolWalletId } }),
    ensureUserWallets(tx, params.userId),
  ]);

  if (uplineOrders.length === 0) return { claimedSeats: 0, claimedUsdt: 0 };

  const candidateKeys = uplineOrders.map((o) => `GLOBAL-TEAM-${o.id}-${params.userId}`);
  const alreadyClaimed = await tx.ledgerTransaction.findMany({
    where: { idempotencyKey: { in: candidateKeys } },
    select: { idempotencyKey: true },
  });
  const claimedSet = new Set(alreadyClaimed.map((t) => t.idempotencyKey));

  let availableGlobalPool = Number(globalPoolWallet.balance);
  let claimedSeats = 0;
  let claimedUsdt = 0;
  const sysPct = config.topupSplit.systemDistributionPct / 100;
  const seatPct = config.globalTeam.ratePerLevelPct / 100;

  for (const order of uplineOrders) {
    const idempotencyKey = `GLOBAL-TEAM-${order.id}-${params.userId}`;
    if (claimedSet.has(idempotencyKey)) continue;

    const perSeat = Math.round(Number(order.amountUsdt) * sysPct * seatPct * 100) / 100;
    if (perSeat <= 0 || availableGlobalPool < perSeat) continue;

    const capped = applyDailyCapAndExcess(
      perSeat,
      config.general.normalDailyMainWalletCapUsdt,
      config
    );
    if (capped.mainWalletCredit <= 0) continue;

    await postLedgerTransaction(tx, {
      eventType: 'GLOBAL_TEAM_INCOME',
      description: `Global Team (15 Down reserved) instant payout · Order ${order.orderNumber}`,
      idempotencyKey,
      ruleVersionId: params.ruleVersionId,
      isSimulated: config.simulationOnly,
      postings: [
        {
          walletId: params.globalPoolWalletId,
          direction: 'DEBIT',
          amount: capped.mainWalletCredit,
        },
        {
          walletId: myWallets.get('MAIN')!,
          direction: 'CREDIT',
          amount: capped.mainWalletCredit,
        },
      ],
    });

    if (params.ruleVersionId) {
      await tx.incomeRecord.create({
        data: {
          userId: params.userId,
          ruleVersionId: params.ruleVersionId,
          incomeType: 'GLOBAL_TEAM',
          grossAmount: perSeat,
          netMainAmount: capped.mainWalletCredit,
          isSimulated: config.simulationOnly,
          metadata: {
            fromUserId: order.userId,
            orderId: order.id,
            orderNumber: order.orderNumber,
          } as Prisma.InputJsonValue,
        },
      });
    }

    availableGlobalPool =
      Math.round((availableGlobalPool - capped.mainWalletCredit) * 100) / 100;
    claimedUsdt = Math.round((claimedUsdt + capped.mainWalletCredit) * 100) / 100;
    claimedSeats += 1;
  }

  return { claimedSeats, claimedUsdt };
}

/**
 * Automatically claims any unclaimed 15-Down reserved Global Team seats
 * across all active package members (idempotent, safe to run on startup).
 */
export async function syncAllReservedGlobalSeats() {
  if (!isDatabaseConfigured()) return { membersChecked: 0, totalClaimedSeats: 0, totalClaimedUsdt: 0 };
  const activeRule = await getActiveRuleVersion();
  return prisma.$transaction(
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
}

/**
 * Updates any active IN_PROGRESS SalaryCycle from legacy 120-day duration
 * to 180 days ($10–$500) or 360 days ($1,000+), counting from original startsAt.
 */
export async function syncSalaryCycleDurations() {
  if (!isDatabaseConfigured()) return { updatedCount: 0 };
  const activeRule = await getActiveRuleVersion();
  const slabs = activeRule.config.salaryCycle.slabs;
  const activeCycles = await prisma.salaryCycle.findMany({
    where: { status: 'IN_PROGRESS' },
  });
  if (activeCycles.length === 0) return { updatedCount: 0 };

  const userIds = activeCycles.map((c) => c.userId);
  const salaryWallets = await prisma.wallet.findMany({
    where: { userId: { in: userIds }, walletType: 'SALARY_QUALIFICATION' },
    select: { userId: true, balance: true },
  });
  const salMap = new Map<string, number>();
  for (const w of salaryWallets) {
    if (w.userId) salMap.set(w.userId, (salMap.get(w.userId) ?? 0) + Number(w.balance));
  }

  let updatedCount = 0;
  for (const cycle of activeCycles) {
    const salBal = salMap.get(cycle.userId) ?? 0;
    const qualifiedSlab = [...slabs].reverse().find((s) => salBal >= s.qualificationUsdt);
    const targetDays = qualifiedSlab && qualifiedSlab.qualificationUsdt >= 1000 ? 360 : 180;
    const nextDaily = qualifiedSlab ? qualifiedSlab.dailySalaryUsdt : Number(cycle.dailySalary);

    if (cycle.durationDays < targetDays || Number(cycle.dailySalary) !== nextDaily) {
      const nextDays = Math.max(cycle.durationDays, targetDays);
      const nextEndsAt = new Date(cycle.startsAt.getTime() + nextDays * 24 * 60 * 60 * 1000);
      await prisma.salaryCycle.update({
        where: { id: cycle.id },
        data: {
          durationDays: nextDays,
          dailySalary: nextDaily,
          endsAt: nextEndsAt,
        },
      });
      updatedCount += 1;
    }
  }
  return { updatedCount };
}

export async function processSimulatedTopup(params: {
  userId: string;
  amountUsdt: number;
  txHash?: string;
  sponsorCode?: string;
  walletAddress?: string;
}) {
  const activeRule = await getActiveRuleVersion();
  const { config } = activeRule;

  if (params.amountUsdt < config.general.minTopupUsdt) {
    throw new Error(`MIN_TOPUP_${config.general.minTopupUsdt}`);
  }

  const split = calculateTopupSplit(params.amountUsdt, config);

  if (!isDatabaseConfigured()) {
    return {
      orderNumber: `ORD-SIM-${Date.now()}`,
      amountUsdt: params.amountUsdt,
      ruleVersion: activeRule.version,
      split,
      levelCommissionsPosted: 0,
      isSimulated: true,
    };
  }

  const txResult = await prisma.$transaction(async (tx) => {
    let newlyRegisteredSession: {
      token: string;
      userId: string;
      memberCode: string;
      referralCode: string;
      walletAddress: string;
      chainId: number;
      walletProvider: string;
      userType: 'ACTIVE_PACKAGE_USER';
      verifiedAt: string;
      isRegistered: boolean;
    } | null = null;

    if (params.userId.startsWith('UNREGISTERED:')) {
      const normalizedAddress = (
        params.walletAddress || params.userId.slice('UNREGISTERED:'.length)
      ).toLowerCase();
      if (!/^0x[a-f0-9]{40}$/.test(normalizedAddress)) {
        throw new Error('Invalid wallet address for registration.');
      }

      let userRecord = await tx.user.findFirst({
        where: {
          OR: [
            { referralCode: normalizedAddress },
            { email: `${normalizedAddress}@wallet.veltrons.io` },
            { walletAddresses: { some: { walletAddress: normalizedAddress } } },
          ],
        },
        select: { id: true, memberCode: true, referralCode: true },
      });

      if (!userRecord) {
        const nonStaffWhere = {
          userRoles: { none: { role: { name: { in: ['ADMIN' as const, 'SUPER_ADMIN' as const] } } } },
        };
        const totalMembers = await tx.user.count({ where: nonStaffWhere });
        const rawSponsor = params.sponsorCode?.trim();
        if (totalMembers > 0 && !rawSponsor) {
          throw new Error(
            'A valid sponsor wallet address or referral ID is required to join and activate.'
          );
        }

        const shortHex = normalizedAddress.slice(2, 8).toUpperCase();
        let memberCode = `VELT-${shortHex}`;
        const existingCode = await tx.user.findUnique({ where: { memberCode } });
        if (existingCode) {
          memberCode = `VELT-${normalizedAddress.slice(2, 10).toUpperCase()}`;
        }

        const now = new Date();
        userRecord = await tx.user.create({
          data: {
            memberCode,
            referralCode: normalizedAddress,
            email: `${normalizedAddress}@wallet.veltrons.io`,
            passwordHash: 'WALLET_ONLY_AUTH',
            status: 'ACTIVE',
            walletAddresses: {
              create: {
                walletAddress: normalizedAddress,
                chainId: 56,
                walletProvider: 'TOKENPOCKET',
                verificationStatus: 'VERIFIED',
                isPrimary: true,
                verifiedAt: now,
              },
            },
            wallets: {
              createMany: {
                data: [
                  { walletType: 'MAIN', currency: 'USDT', isSimulated: config.simulationOnly },
                  {
                    walletType: 'SALARY_QUALIFICATION',
                    currency: 'USDT',
                    isSimulated: config.simulationOnly,
                  },
                ],
              },
            },
          },
          select: { id: true, memberCode: true, referralCode: true },
        });
      }

      params = { ...params, userId: userRecord.id };
      newlyRegisteredSession = {
        token: signAuthToken({
          sub: userRecord.id,
          role: 'USER',
          memberCode: userRecord.memberCode,
          walletAddress: normalizedAddress,
        }),
        userId: userRecord.id,
        memberCode: userRecord.memberCode,
        referralCode: userRecord.referralCode,
        walletAddress: normalizedAddress,
        chainId: 56,
        walletProvider: 'TOKENPOCKET',
        userType: 'ACTIVE_PACKAGE_USER',
        verifiedAt: new Date().toISOString(),
        isRegistered: true,
      };
    }

    await acquireUserTransactionLock(tx, params.userId);

    // Enforce mandatory sponsor/referral for activation (except the root/first user)
    const existingRef = await tx.referral.findUnique({ where: { userId: params.userId } });
    if (!existingRef) {
      const nonStaffWhere = {
        userRoles: { none: { role: { name: { in: ['ADMIN' as const, 'SUPER_ADMIN' as const] } } } },
      };
      const [totalMembers, earliestMember] = await Promise.all([
        tx.user.count({ where: nonStaffWhere }),
        tx.user.findFirst({
          where: nonStaffWhere,
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        }),
      ]);
      const isRootUser = totalMembers <= 1 || earliestMember?.id === params.userId;
      const rawSponsor = params.sponsorCode?.trim();

      if (!rawSponsor) {
        if (!isRootUser) {
          throw new Error(
            'A valid sponsor wallet address or referral ID is required to join and activate.'
          );
        }
      } else {
        const sponsor = await tx.user.findFirst({
          where: {
            OR: [
              { referralCode: rawSponsor.toLowerCase() },
              { memberCode: rawSponsor.toUpperCase() },
              { walletAddresses: { some: { walletAddress: rawSponsor.toLowerCase() } } },
            ],
          },
        });
        if (!sponsor || sponsor.id === params.userId) {
          throw new Error('Invalid sponsor wallet address or referral ID. Please check and try again.');
        }

        // Block referrals from unactivated sponsors (must have at least 1 confirmed package)
        const sponsorActiveOrders = await tx.packageOrder.count({
          where: { userId: sponsor.id, status: 'CONFIRMED' },
        });
        if (sponsorActiveOrders === 0) {
          throw new Error(
            'This referral link is not active yet. The sponsor must activate their ID with $10+ USDT first.'
          );
        }

        await tx.referral.create({
          data: { userId: params.userId, sponsorId: sponsor.id, status: 'ACTIVE' },
        });
        const sponsorAncestors = await tx.memberClosure.findMany({
          where: { descendantId: sponsor.id, depth: { lt: 30 } },
        });
        await tx.memberClosure.createMany({
          data: [
            { ancestorId: sponsor.id, descendantId: params.userId, depth: 1 },
            ...sponsorAncestors.map((a) => ({
              ancestorId: a.ancestorId,
              descendantId: params.userId,
              depth: a.depth + 1,
            })),
          ],
          skipDuplicates: true,
        });
      }
    }

    const userWallets = await ensureUserWallets(tx, params.userId);
    const systemWallets = await ensureSystemPoolWallets(tx);
    const salaryWalletId = userWallets.get('SALARY_QUALIFICATION')!;

    const ruleRow = await tx.rewardRuleVersion.findFirst({
      orderBy: { versionNumber: 'desc' },
    });

    const idempotencyKey = `TOPUP-${params.userId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const orderNumber = `ORD-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    let pkg = await tx.package.findFirst({ where: { code: 'FLEXIBLE_TOPUP' } });
    if (!pkg) {
      pkg = await tx.package.create({
        data: {
          code: 'FLEXIBLE_TOPUP',
          name: 'Flexible USDT Top-Up',
          description: 'Dynamic custom-amount top-up on BNB Smart Chain (BEP-20 USDT)',
          priceUsdt: 10,
          isActive: true,
        },
      });
    }

    const createdOrder = await tx.packageOrder.create({
      data: {
        orderNumber,
        userId: params.userId,
        packageId: pkg.id,
        amountUsdt: params.amountUsdt,
        chainId: 56,
        status: 'CONFIRMED',
        idempotencyKey,
        confirmedAt: new Date(),
      },
    });

    // 1. Post Double-Entry Ledger for Top-Up: 40% Salary Qualification + 60% System Pools
    await postLedgerTransaction(tx, {
      eventType: 'TOPUP_ALLOCATION',
      description: `Top-up $${params.amountUsdt.toFixed(2)} USDT (${config.topupSplit.salaryWalletPct}% Salary / ${config.topupSplit.systemDistributionPct}% System)`,
      idempotencyKey,
      ruleVersionId: ruleRow?.id,
      isSimulated: config.simulationOnly,
      metadata: { orderNumber, txHash: params.txHash ?? null },
      postings: [
        { walletId: salaryWalletId, direction: 'CREDIT', amount: split.salaryWallet },
        {
          walletId: systemWallets.get('MATCHING_POOL')!,
          direction: 'CREDIT',
          amount: split.pools.matching,
        },
        {
          walletId: systemWallets.get('GLOBAL_TEAM_POOL')!,
          direction: 'CREDIT',
          amount: split.pools.globalTeam,
        },
        {
          walletId: systemWallets.get('LEVEL_INCOME_POOL')!,
          direction: 'CREDIT',
          amount: split.pools.levelIncome,
        },
        {
          walletId: systemWallets.get('VIP_POOL')!,
          direction: 'CREDIT',
          amount: split.pools.vipPool,
        },
        {
          walletId: systemWallets.get('DIAMOND_POOL')!,
          direction: 'CREDIT',
          amount: split.pools.diamondPool,
        },
      ],
    });

    // 2. Update Salary Qualification & 120-Day Salary Cycle
    const updatedSalaryWallet = await tx.wallet.findUniqueOrThrow({
      where: { id: salaryWalletId },
    });
    const salaryBalance = Number(updatedSalaryWallet.balance);
    const qualifiedSlab = [...config.salaryCycle.slabs]
      .reverse()
      .find((s) => salaryBalance >= s.qualificationUsdt);

    if (qualifiedSlab) {
      await tx.salaryQualification.create({
        data: {
          userId: params.userId,
          slabAmount: qualifiedSlab.qualificationUsdt,
          dailySalary: qualifiedSlab.dailySalaryUsdt,
          status: 'QUALIFIED',
          qualifiedAt: new Date(),
        },
      });

      const targetDays = qualifiedSlab.qualificationUsdt >= 1000 ? 360 : 180;
      const activeCycle = await tx.salaryCycle.findFirst({
        where: { userId: params.userId, status: 'IN_PROGRESS' },
      });
      if (!activeCycle) {
        const startsAt = new Date();
        const endsAt = new Date(
          startsAt.getTime() + targetDays * 24 * 60 * 60 * 1000
        );
        const existingCyclesCount = await tx.salaryCycle.count({
          where: { userId: params.userId },
        });
        await tx.salaryCycle.create({
          data: {
            userId: params.userId,
            cycleNumber: existingCyclesCount + 1,
            dailySalary: qualifiedSlab.dailySalaryUsdt,
            durationDays: targetDays,
            startsAt,
            endsAt,
            status: 'IN_PROGRESS',
          },
        });
      } else if (
        activeCycle.durationDays !== targetDays ||
        Number(activeCycle.dailySalary) !== qualifiedSlab.dailySalaryUsdt
      ) {
        const nextDays = Math.max(activeCycle.durationDays, targetDays);
        const endsAt = new Date(
          activeCycle.startsAt.getTime() + nextDays * 24 * 60 * 60 * 1000
        );
        await tx.salaryCycle.update({
          where: { id: activeCycle.id },
          data: {
            dailySalary: qualifiedSlab.dailySalaryUsdt,
            durationDays: nextDays,
            endsAt,
          },
        });
      }
    }

    // 3 & 4. Distribute Instant L1–L9 Level Income + Instant Global Team (15+15)
    const { levelCommissionsPosted, globalSeatsCredited, globalTeamPaid } =
      await distributeInstantTeamIncome(tx, {
        userId: params.userId,
        sourceKey: createdOrder.id,
        sourceLabel: `Order ${orderNumber}`,
        systemPoolAmount: split.systemPool,
        globalPoolWalletId: systemWallets.get('GLOBAL_TEAM_POOL')!,
        ruleVersionId: ruleRow?.id,
        config,
        metadata: { orderId: createdOrder.id, orderNumber },
      });

    // 4b. Claim any reserved 15-Down Global Team seats from active uplines' earlier deposits
    const { claimedSeats, claimedUsdt } = await claimReservedDownlineGlobalIncome(tx, {
      userId: params.userId,
      globalPoolWalletId: systemWallets.get('GLOBAL_TEAM_POOL')!,
      ruleVersionId: ruleRow?.id,
      config,
    });

    // Mark order settled for Global Team so 12:00 AM cron does not double-pay
    await tx.ledgerTransaction.upsert({
      where: { idempotencyKey: `GLOBAL-ORDER-SETTLED-${createdOrder.id}` },
      update: {},
      create: {
        reference: `GLB-${orderNumber}`,
        idempotencyKey: `GLOBAL-ORDER-SETTLED-${createdOrder.id}`,
        eventType: 'GLOBAL_TEAM_SETTLEMENT_MARKER',
        description: `Instant Global Team settlement completed for order ${orderNumber} ($${globalTeamPaid})`,
        ruleVersionId: ruleRow?.id,
        isSimulated: config.simulationOnly,
        metadata: { orderId: createdOrder.id, paidUsdt: globalTeamPaid },
      },
    });

    const affectedRows = await tx.incomeRecord.findMany({
      where: {
        createdAt: { gte: new Date(Date.now() - 15_000) },
      },
      select: { userId: true },
    });
    const ancestorRows = await tx.memberClosure.findMany({
      where: { descendantId: params.userId },
      select: { ancestorId: true },
    });
    const notifiedUserIds = Array.from(
      new Set([
        params.userId,
        ...affectedRows.map((r) => r.userId),
        ...ancestorRows.map((r) => r.ancestorId),
      ])
    );

    return {
      orderNumber,
      amountUsdt: params.amountUsdt,
      ruleVersion: activeRule.version,
      split,
      levelCommissionsPosted,
      globalSeatsCredited: globalSeatsCredited + claimedSeats,
      globalTeamPaid: Math.round((globalTeamPaid + claimedUsdt) * 100) / 100,
      isSimulated: config.simulationOnly,
      ...(newlyRegisteredSession ? { session: newlyRegisteredSession } : {}),
      _notifiedUserIds: notifiedUserIds,
      _depositorId: params.userId,
    };
  }, { maxWait: 10000, timeout: 30000 });

  const { _notifiedUserIds, _depositorId, ...publicResult } = txResult;
  emitUserUpdate(_depositorId, 'deposit:confirmed', {
    orderNumber: publicResult.orderNumber,
    amountUsdt: publicResult.amountUsdt,
    globalSeatsCredited: publicResult.globalSeatsCredited,
    globalTeamPaid: publicResult.globalTeamPaid,
  });
  emitUsersUpdate(_notifiedUserIds, 'income:credited', {
    source: 'TOPUP',
    orderNumber: publicResult.orderNumber,
    amountUsdt: publicResult.amountUsdt,
  });
  emitAdminUpdate('dashboard:refresh', {
    reason: 'TOPUP',
    orderNumber: publicResult.orderNumber,
    amountUsdt: publicResult.amountUsdt,
  });

  const modeTag = publicResult.isSimulated ? ' [SIM]' : '';
  sendAdminAlert(
    [
      `<b>New Deposit / Activation${modeTag}</b>`,
      `• Order: <code>${escapeHtml(publicResult.orderNumber)}</code>`,
      `• Amount: <b>$${publicResult.amountUsdt.toFixed(2)} USDT</b>`,
      `• Wallet: <code>${escapeHtml(maskWallet(params.walletAddress))}</code>`,
      `• Level Payouts: ${publicResult.levelCommissionsPosted} | Global Seats: ${publicResult.globalSeatsCredited} ($${publicResult.globalTeamPaid.toFixed(2)})`,
      params.txHash ? `• TxHash: <code>${escapeHtml(params.txHash.slice(0, 14))}...${escapeHtml(params.txHash.slice(-6))}</code>` : '',
    ]
      .filter(Boolean)
      .join('\n')
  );
  if (!publicResult.isSimulated) {
    sendChannelPost(
      [
        '<b>New Package Activated on Veltrons</b>',
        `• Amount: <b>$${publicResult.amountUsdt.toFixed(2)} USDT</b>`,
        `• Global Team Seats Paid: <b>${publicResult.globalSeatsCredited}</b>`,
        'Join now: https://veltrons.io/app',
      ].join('\n')
    );
  }

  return publicResult;
}
