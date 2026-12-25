import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import { emitAdminUpdate, emitUsersUpdate } from '../lib/realtime';
import type { BodhDynamicRuleConfig } from '../types/rules';
import {
  applyDailyCapAndExcess,
  calculateTopupSplit,
} from './rewardCalculatorService';
import {
  ensureSystemPoolWallets,
  ensureUserWallets,
} from './ledgerService';
import { getActiveRuleVersion } from './ruleConfigService';
import { settleSequentialMatchingPool } from './matchingEngineService';
import { escapeHtml, sendAdminAlert, sendChannelPost } from './telegramService';

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function getSettlementDateKey(date = new Date()): string {
  // Use Asia/Kolkata (IST) calendar date by default, configurable via SETTLEMENT_TIMEZONE
  const tz = process.env.SETTLEMENT_TIMEZONE || 'Asia/Kolkata';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to UTC
  }
  return date.toISOString().slice(0, 10);
}

export interface DailySettlementSummary {
  dateKey: string;
  executedAt: string;
  isSimulated: boolean;
  globalTeamOrdersSettled: number;
  globalTeamPaidUsdt: number;
  dailySalaryMembersPaid: number;
  dailySalaryPaidUsdt: number;
  matchingMembersPaid: number;
  matchingPaidUsdt: number;
  vipMembersPaid: number;
  vipPaidUsdt: number;
  diamondMembersPaid: number;
  diamondPaidUsdt: number;
  totalDistributedUsdt: number;
  skipped?: boolean;
  skippedReason?: string;
}

/**
 * Credits a member's MAIN wallet with daily cap + excess recycling (60% system / 40% salary)
 * and optionally debits a system pool wallet. Idempotent via idempotencyKey.
 */
async function creditDailyIncome(params: {
  userId: string;
  grossAmount: number;
  incomeType: string;
  eventType: string;
  description: string;
  idempotencyKey: string;
  ruleVersionId?: string;
  sourcePoolWalletId?: string;
  mainWalletId?: string;
  mainWalletBalances?: Map<string, number>;
  poolBalances?: Map<string, number>;
  existingKeys?: Set<string>;
  config: BodhDynamicRuleConfig;
  metadata?: Record<string, unknown>;
}): Promise<number> {
  if (params.grossAmount <= 0) return 0;
  if (params.existingKeys?.has(params.idempotencyKey)) return 0;

  const capped = applyDailyCapAndExcess(
    params.grossAmount,
    params.config.general.normalDailyMainWalletCapUsdt,
    params.config
  );
  if (capped.mainWalletCredit <= 0) return 0;

  let resolvedMainWalletId = params.mainWalletId;
  if (!resolvedMainWalletId) {
    const wallets = await prisma.$transaction((tx) => ensureUserWallets(tx, params.userId));
    resolvedMainWalletId = wallets.get('MAIN')!;
  }

  const prevMainBal = params.mainWalletBalances?.get(resolvedMainWalletId) ?? 0;
  const nextMainBal = round2(prevMainBal + capped.mainWalletCredit);
  params.mainWalletBalances?.set(resolvedMainWalletId, nextMainBal);

  const entriesData: {
    walletId: string;
    direction: 'CREDIT' | 'DEBIT';
    amount: number;
    balanceAfter: number;
  }[] = [
    {
      walletId: resolvedMainWalletId,
      direction: 'CREDIT',
      amount: capped.mainWalletCredit,
      balanceAfter: nextMainBal,
    },
  ];

  if (params.sourcePoolWalletId) {
    const prevPoolBal = params.poolBalances?.get(params.sourcePoolWalletId) ?? 0;
    const nextPoolBal = round2(Math.max(0, prevPoolBal - capped.mainWalletCredit));
    params.poolBalances?.set(params.sourcePoolWalletId, nextPoolBal);
    entriesData.push({
      walletId: params.sourcePoolWalletId,
      direction: 'DEBIT',
      amount: capped.mainWalletCredit,
      balanceAfter: nextPoolBal,
    });
  }

  try {
    await prisma.ledgerTransaction.create({
      data: {
        reference: `TXN-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        idempotencyKey: params.idempotencyKey,
        eventType: params.eventType,
        description: params.description,
        ruleVersionId: params.ruleVersionId,
        isSimulated: params.config.simulationOnly,
        metadata: (params.metadata ?? {}) as Prisma.InputJsonValue,
        entries: { create: entriesData },
      },
    });
  } catch {
    // Unique constraint on idempotencyKey -> already credited
    return 0;
  }

  const updates: Promise<unknown>[] = [
    prisma.wallet.update({
      where: { id: resolvedMainWalletId },
      data: { balance: { increment: capped.mainWalletCredit } },
    }),
  ];

  if (params.sourcePoolWalletId) {
    updates.push(
      prisma.wallet.update({
        where: { id: params.sourcePoolWalletId },
        data: { balance: { decrement: capped.mainWalletCredit } },
      })
    );
  }

  if (params.ruleVersionId) {
    updates.push(
      prisma.incomeRecord.create({
        data: {
          userId: params.userId,
          ruleVersionId: params.ruleVersionId,
          incomeType: params.incomeType,
          grossAmount: params.grossAmount,
          netMainAmount: capped.mainWalletCredit,
          isSimulated: params.config.simulationOnly,
          metadata: (params.metadata ?? {}) as Prisma.InputJsonValue,
        },
      })
    );
  }

  await Promise.all(updates);
  params.existingKeys?.add(params.idempotencyKey);
  return capped.mainWalletCredit;
}

function hasSubtreeSalaryAchiever(
  rootId: string,
  childrenMap: Map<string, string[]>,
  salaryMap: Map<string, number>,
  minSalary: number,
  visited = new Set<string>()
): boolean {
  if (visited.has(rootId)) return false;
  visited.add(rootId);
  if ((salaryMap.get(rootId) ?? 0) >= minSalary) return true;
  for (const child of childrenMap.get(rootId) ?? []) {
    if (hasSubtreeSalaryAchiever(child, childrenMap, salaryMap, minSalary, visited)) {
      return true;
    }
  }
  return false;
}

export async function runDailyMidnightSettlement(
  customDateKey?: string
): Promise<DailySettlementSummary> {
  const dateKey = customDateKey || getSettlementDateKey();
  const activeRule = await getActiveRuleVersion();
  const { config } = activeRule;

  if (!isDatabaseConfigured()) {
    return {
      dateKey,
      executedAt: new Date().toISOString(),
      isSimulated: config.simulationOnly,
      globalTeamOrdersSettled: 0,
      globalTeamPaidUsdt: 0,
      dailySalaryMembersPaid: 0,
      dailySalaryPaidUsdt: 0,
      matchingMembersPaid: 0,
      matchingPaidUsdt: 0,
      vipMembersPaid: 0,
      vipPaidUsdt: 0,
      diamondMembersPaid: 0,
      diamondPaidUsdt: 0,
      totalDistributedUsdt: 0,
    };
  }

  const cronSettingKey = `cron_lock:daily_settlement:${dateKey}`;
  const existingCronLock = await prisma.systemSetting.findUnique({ where: { key: cronSettingKey } });
  const lockVal = existingCronLock?.value as { status?: string; startedAt?: string } | null;
  let lockSkip: 'ALREADY_SETTLED_FOR_DATE' | 'CONCURRENT_CRON_LOCK_HELD' | null = null;
  if (lockVal?.status === 'COMPLETED') {
    lockSkip = 'ALREADY_SETTLED_FOR_DATE';
  } else if (
    lockVal?.status === 'RUNNING' &&
    lockVal.startedAt &&
    Date.now() - new Date(lockVal.startedAt).getTime() < 45_000
  ) {
    lockSkip = 'CONCURRENT_CRON_LOCK_HELD';
  } else {
    await prisma.systemSetting.upsert({
      where: { key: cronSettingKey },
      update: {
        value: { status: 'RUNNING', startedAt: new Date().toISOString() },
        description: `Duplicate cron guard for ${dateKey}`,
      },
      create: {
        key: cronSettingKey,
        value: { status: 'RUNNING', startedAt: new Date().toISOString() },
        description: `Duplicate cron guard for ${dateKey}`,
      },
    });
  }
  const lockCheck = { skip: lockSkip };

  if (lockCheck.skip) {
    return {
      dateKey,
      executedAt: new Date().toISOString(),
      isSimulated: config.simulationOnly,
      globalTeamOrdersSettled: 0,
      globalTeamPaidUsdt: 0,
      dailySalaryMembersPaid: 0,
      dailySalaryPaidUsdt: 0,
      matchingMembersPaid: 0,
      matchingPaidUsdt: 0,
      vipMembersPaid: 0,
      vipPaidUsdt: 0,
      diamondMembersPaid: 0,
      diamondPaidUsdt: 0,
      totalDistributedUsdt: 0,
      skipped: true,
      skippedReason: lockCheck.skip,
    };
  }

  const ruleRow = await prisma.rewardRuleVersion.findFirst({
    orderBy: { versionNumber: 'desc' },
  });
  const ruleVersionId = ruleRow?.id;
  const systemWallets = await prisma.$transaction((tx) => ensureSystemPoolWallets(tx));

  // Load active members in global chronological order (excluding admin accounts)
  const activeMembers = await prisma.user.findMany({
    where: {
      status: 'ACTIVE',
      userRoles: {
        none: {
          role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } },
        },
      },
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, createdAt: true },
  });
  const globalIndexMap = new Map<string, number>();
  activeMembers.forEach((m, idx) => globalIndexMap.set(m.id, idx));

  // Build referral tree & salary map
  const referrals = await prisma.referral.findMany({
    select: { userId: true, sponsorId: true },
  });
  const childrenMap = new Map<string, string[]>();
  for (const r of referrals) {
    if (!r.sponsorId) continue;
    const list = childrenMap.get(r.sponsorId) ?? [];
    list.push(r.userId);
    childrenMap.set(r.sponsorId, list);
  }

  const [salaryWallets, mainWallets, poolWallets] = await Promise.all([
    prisma.wallet.findMany({
      where: { walletType: 'SALARY_QUALIFICATION', userId: { not: null } },
      select: { userId: true, balance: true },
    }),
    prisma.wallet.findMany({
      where: { walletType: 'MAIN', userId: { not: null } },
      select: { id: true, userId: true, balance: true },
    }),
    prisma.wallet.findMany({
      where: { userId: null },
      select: { id: true, balance: true },
    }),
  ]);
  const salaryQualMap = new Map<string, number>();
  for (const w of salaryWallets) {
    if (w.userId) salaryQualMap.set(w.userId, Number(w.balance));
  }
  const mainWalletMap = new Map<string, string>();
  const mainWalletBalances = new Map<string, number>();
  for (const w of mainWallets) {
    if (w.userId) mainWalletMap.set(w.userId, w.id);
    mainWalletBalances.set(w.id, Number(w.balance));
  }
  const poolBalances = new Map<string, number>();
  for (const w of poolWallets) {
    poolBalances.set(w.id, Number(w.balance));
  }

  // ------------------------------------------------------------------
  // 1. GLOBAL TEAM (15 up + 15 down @ 1.25% of systemPool per seat)
  // ------------------------------------------------------------------
  let globalTeamOrdersSettled = 0;
  let globalTeamPaidUsdt = 0;
  const globalPoolWalletId = systemWallets.get('GLOBAL_TEAM_POOL')!;
  const globalPoolWallet = await prisma.wallet.findUniqueOrThrow({
    where: { id: globalPoolWalletId },
  });
  let availableGlobalPool = Number(globalPoolWallet.balance);

  const [recentOrders, settledMarkers] = await Promise.all([
    prisma.packageOrder.findMany({
      where: { status: 'CONFIRMED' },
      orderBy: { createdAt: 'asc' },
      take: 250,
    }),
    prisma.ledgerTransaction.findMany({
      where: { eventType: 'GLOBAL_TEAM_SETTLEMENT_MARKER' },
      select: { idempotencyKey: true },
    }),
  ]);
  const settledOrderMarkerSet = new Set(settledMarkers.map((m) => m.idempotencyKey));
  const unsettledOrders = recentOrders
    .filter((o) => !settledOrderMarkerSet.has(`GLOBAL-ORDER-SETTLED-${o.id}`))
    .slice(0, 3);

  for (const order of unsettledOrders) {
    const orderMarkerKey = `GLOBAL-ORDER-SETTLED-${order.id}`;

    const userIdx = globalIndexMap.get(order.userId);
    if (userIdx === undefined) continue;

    const split = calculateTopupSplit(Number(order.amountUsdt), config);
    const perSeat = round2((split.systemPool * config.globalTeam.ratePerLevelPct) / 100);
    if (perSeat <= 0) continue;

    const seatTargets: string[] = [];
    for (let up = 1; up <= config.globalTeam.uplineLevels; up++) {
      const target = activeMembers[userIdx - up];
      if (target) seatTargets.push(target.id);
    }
    for (let down = 1; down <= config.globalTeam.downlineLevels; down++) {
      const target = activeMembers[userIdx + down];
      if (target) seatTargets.push(target.id);
    }

    let orderPaid = 0;
    for (const seatUserId of seatTargets) {
      if (availableGlobalPool < perSeat) break;
      const paid = await creditDailyIncome({
        userId: seatUserId,
        grossAmount: perSeat,
        incomeType: 'GLOBAL_TEAM',
        eventType: 'GLOBAL_TEAM_INCOME',
        description: `Global Team (15+15) daily settlement from order ${order.orderNumber}`,
        idempotencyKey: `GLOBAL-TEAM-${order.id}-${seatUserId}`,
        ruleVersionId,
        sourcePoolWalletId: globalPoolWalletId,
        mainWalletId: mainWalletMap.get(seatUserId),
        mainWalletBalances,
        poolBalances,
        config,
        metadata: { dateKey, fromUserId: order.userId, orderId: order.id, orderNumber: order.orderNumber },
      });
      if (paid > 0) {
        availableGlobalPool = round2(availableGlobalPool - paid);
        orderPaid = round2(orderPaid + paid);
      }
    }

    // Record marker so this order is never re-processed
    await prisma.ledgerTransaction.upsert({
      where: { idempotencyKey: orderMarkerKey },
      update: {},
      create: {
        reference: `GLB-${order.orderNumber}`,
        idempotencyKey: orderMarkerKey,
        eventType: 'GLOBAL_TEAM_SETTLEMENT_MARKER',
        description: `Global Team settlement completed for order ${order.orderNumber} ($${orderPaid})`,
        ruleVersionId,
        isSimulated: config.simulationOnly,
        metadata: { dateKey, orderId: order.id, paidUsdt: orderPaid },
      },
    });

    globalTeamOrdersSettled += 1;
    globalTeamPaidUsdt = round2(globalTeamPaidUsdt + orderPaid);
  }

  // ------------------------------------------------------------------
  // 2. DAILY SALARY PAYOUT (120-Day Active Salary Cycles)
  // ------------------------------------------------------------------
  let dailySalaryMembersPaid = 0;
  let dailySalaryPaidUsdt = 0;
  const now = new Date();
  const activeCycles = await prisma.salaryCycle.findMany({
    where: { status: 'IN_PROGRESS' },
  });

  const currentDailySalaryMap = new Map<string, number>();
  for (const cycle of activeCycles) {
    currentDailySalaryMap.set(cycle.userId, Number(cycle.dailySalary));
  }

  for (const cycle of activeCycles) {
    if (now > cycle.endsAt) {
      await prisma.salaryCycle.update({
        where: { id: cycle.id },
        data: { status: 'EXPIRED' },
      });
      continue;
    }

    const qualBal = salaryQualMap.get(cycle.userId) ?? 0;
    let qualifiedDaily = 0;
    for (const slab of config.salaryCycle.slabs) {
      if (qualBal < slab.qualificationUsdt) break;
      const rule = config.salaryCycle.achieverRules.find(
        (r) => r.ownDailySalaryUsdt === slab.dailySalaryUsdt
      );
      if (!rule) {
        qualifiedDaily = slab.dailySalaryUsdt;
        continue;
      }
      const directIds = childrenMap.get(cycle.userId) ?? [];
      let legs = 0;
      for (const dId of directIds) {
        if (
          hasSubtreeSalaryAchiever(
            dId,
            childrenMap,
            currentDailySalaryMap,
            rule.eachAchieverSalaryUsdt
          )
        ) {
          legs += 1;
        }
      }
      if (legs >= rule.differentLegs) {
        qualifiedDaily = slab.dailySalaryUsdt;
      }
    }

    const payout = qualifiedDaily > 0 ? qualifiedDaily : Number(cycle.dailySalary);
    const paid = await creditDailyIncome({
      userId: cycle.userId,
      grossAmount: payout,
      incomeType: 'DAILY_SALARY',
      eventType: 'DAILY_SALARY_PAYOUT',
      description: `Growth Reward payout (${dateKey}) - $${payout}/day`,
      idempotencyKey: `SALARY-${dateKey}-${cycle.userId}`,
      ruleVersionId,
      mainWalletId: mainWalletMap.get(cycle.userId),
      mainWalletBalances,
      config,
      metadata: { dateKey, cycleId: cycle.id, cycleNumber: cycle.cycleNumber },
    });

    if (paid > 0) {
      dailySalaryMembersPaid += 1;
      dailySalaryPaidUsdt = round2(dailySalaryPaidUsdt + paid);
    }
  }

  // ------------------------------------------------------------------
  // 3. MATCHING POOL DAILY DISTRIBUTION (Sequential Carry-Forward)
  // ------------------------------------------------------------------
  const matchingPoolWalletId = systemWallets.get('MATCHING_POOL')!;
  const matchingPoolWallet = await prisma.wallet.findUniqueOrThrow({
    where: { id: matchingPoolWalletId },
  });
  const matchingPoolBal = Number(matchingPoolWallet.balance);
  const { matchingMembersPaid, matchingPaidUsdt } =
    await settleSequentialMatchingPool({
      dateKey,
      now,
      activeMembers,
      childrenMap,
      matchingPoolWalletId,
      matchingPoolBal,
      creditUserMatchingIncome: async ({
        userId,
        grossAmount,
        description,
        idempotencyKey,
        metadata,
      }) =>
        creditDailyIncome({
          userId,
          grossAmount,
          incomeType: 'MATCHING_POOL',
          eventType: 'MATCHING_POOL_PAYOUT',
          description,
          idempotencyKey,
          ruleVersionId,
          sourcePoolWalletId: matchingPoolWalletId,
          mainWalletId: mainWalletMap.get(userId),
          mainWalletBalances,
          poolBalances,
          config,
          metadata,
        }),
    });

  // ------------------------------------------------------------------
  // 4. VIP CLUB DAILY DISTRIBUTION (VIP-1 .. VIP-5)
  // ------------------------------------------------------------------
  let vipMembersPaid = 0;
  let vipPaidUsdt = 0;
  const vipPoolWalletId = systemWallets.get('VIP_POOL')!;
  const vipPoolWallet = await prisma.wallet.findUniqueOrThrow({
    where: { id: vipPoolWalletId },
  });
  const vipPoolBal = Number(vipPoolWallet.balance);

  const qualifiedVips: { userId: string; level: number; maxDailyUsdt: number }[] = [];
  for (const m of activeMembers) {
    const directIds = childrenMap.get(m.id) ?? [];
    let highestTier: (typeof config.vipClub)[number] | null = null;
    for (const tier of config.vipClub) {
      let legs = 0;
      for (const dId of directIds) {
        if (
          hasSubtreeSalaryAchiever(
            dId,
            childrenMap,
            currentDailySalaryMap,
            tier.eachAchieverSalaryUsdt
          )
        ) {
          legs += 1;
        }
      }
      if (legs >= tier.differentLegs) {
        highestTier = tier;
        await prisma.vipMembership.upsert({
          where: { userId_vipLevel: { userId: m.id, vipLevel: tier.level } },
          update: { status: 'QUALIFIED', qualifiedAt: now },
          create: {
            userId: m.id,
            vipLevel: tier.level,
            status: 'QUALIFIED',
            qualifiedAt: now,
          },
        });
      }
    }
    if (highestTier) {
      qualifiedVips.push({
        userId: m.id,
        level: highestTier.level,
        maxDailyUsdt: highestTier.maxDailyUsdt,
      });
    }
  }

  if (vipPoolBal >= 1 && qualifiedVips.length > 0) {
    const distributableVip = round2(vipPoolBal * 0.25);
    const perVip = round2(distributableVip / qualifiedVips.length);
    for (const v of qualifiedVips) {
      const cappedAmt = Math.min(perVip, v.maxDailyUsdt);
      if (cappedAmt < 0.01) continue;
      const paid = await creditDailyIncome({
        userId: v.userId,
        grossAmount: cappedAmt,
        incomeType: 'VIP_POOL',
        eventType: 'VIP_POOL_PAYOUT',
        description: `VIP-${v.level} Daily Pool Payout (${dateKey})`,
        idempotencyKey: `VIP-${dateKey}-${v.userId}`,
        ruleVersionId,
        sourcePoolWalletId: vipPoolWalletId,
        mainWalletId: mainWalletMap.get(v.userId),
        mainWalletBalances,
        poolBalances,
        config,
        metadata: { dateKey, vipLevel: v.level },
      });
      if (paid > 0) {
        vipMembersPaid += 1;
        vipPaidUsdt = round2(vipPaidUsdt + paid);
      }
    }
  }

  // ------------------------------------------------------------------
  // 5. DIAMOND CLUB DAILY DISTRIBUTION (with closedLoopFallback)
  // ------------------------------------------------------------------
  let diamondMembersPaid = 0;
  let diamondPaidUsdt = 0;
  const diamondPoolWalletId = systemWallets.get('DIAMOND_POOL')!;
  const diamondPoolWallet = await prisma.wallet.findUniqueOrThrow({
    where: { id: diamondPoolWalletId },
  });
  const diamondPoolBal = Number(diamondPoolWallet.balance);

  const vip5Set = new Set(
    qualifiedVips.filter((v) => v.level === 5).map((v) => v.userId)
  );
  const qualifiedDiamonds: {
    userId: string;
    tier: string;
    maxDailyMainWalletUsdt: number;
  }[] = [];

  for (const m of activeMembers) {
    const directIds = childrenMap.get(m.id) ?? [];
    const directVip5Count = directIds.filter((d) => vip5Set.has(d)).length;
    let matchedDiamond: (typeof config.diamondClub.tiers)[number] | null = null;
    for (const dt of config.diamondClub.tiers) {
      if (directVip5Count >= dt.directVip5Required) {
        matchedDiamond = dt;
      }
    }
    if (matchedDiamond) {
      await prisma.diamondMembership.upsert({
        where: { userId: m.id },
        update: {
          diamondTier: matchedDiamond.tier,
          status: 'QUALIFIED',
          qualifiedAt: now,
        },
        create: {
          userId: m.id,
          diamondTier: matchedDiamond.tier,
          status: 'QUALIFIED',
          qualifiedAt: now,
        },
      });
      qualifiedDiamonds.push({
        userId: m.id,
        tier: matchedDiamond.tier,
        maxDailyMainWalletUsdt: matchedDiamond.maxDailyMainWalletUsdt,
      });
    }
  }

  if (diamondPoolBal >= 1 && qualifiedDiamonds.length > 0) {
    const distributableDiamond = round2(diamondPoolBal * 0.25);
    const perDiamond = round2(distributableDiamond / qualifiedDiamonds.length);
    for (const d of qualifiedDiamonds) {
      const cappedAmt = Math.min(perDiamond, d.maxDailyMainWalletUsdt);
      if (cappedAmt < 0.01) continue;
      const paid = await creditDailyIncome({
        userId: d.userId,
        grossAmount: cappedAmt,
        incomeType: 'DIAMOND_POOL',
        eventType: 'DIAMOND_POOL_PAYOUT',
        description: `${d.tier} Daily Pool Payout (${dateKey})`,
        idempotencyKey: `DIAMOND-${dateKey}-${d.userId}`,
        ruleVersionId,
        sourcePoolWalletId: diamondPoolWalletId,
        mainWalletId: mainWalletMap.get(d.userId),
        mainWalletBalances,
        poolBalances,
        config,
        metadata: { dateKey, diamondTier: d.tier },
      });
      if (paid > 0) {
        diamondMembersPaid += 1;
        diamondPaidUsdt = round2(diamondPaidUsdt + paid);
      }
    }
  }

  const summary: DailySettlementSummary = {
    dateKey,
    executedAt: now.toISOString(),
    isSimulated: config.simulationOnly,
    globalTeamOrdersSettled,
    globalTeamPaidUsdt,
    dailySalaryMembersPaid,
    dailySalaryPaidUsdt,
    matchingMembersPaid,
    matchingPaidUsdt,
    vipMembersPaid,
    vipPaidUsdt,
    diamondMembersPaid,
    diamondPaidUsdt,
    totalDistributedUsdt: round2(
      globalTeamPaidUsdt +
        dailySalaryPaidUsdt +
        matchingPaidUsdt +
        vipPaidUsdt +
        diamondPaidUsdt
    ),
  };

  await prisma.systemSetting.upsert({
    where: { key: 'daily_settlement_last_run' },
    update: {
      value: summary as unknown as Prisma.InputJsonValue,
      description: 'Last 12:00 AM daily income settlement summary',
    },
    create: {
      key: 'daily_settlement_last_run',
      value: summary as unknown as Prisma.InputJsonValue,
      description: 'Last 12:00 AM daily income settlement summary',
    },
  });

  await prisma.systemSetting.upsert({
    where: { key: cronSettingKey },
    update: {
      value: { status: 'COMPLETED', completedAt: now.toISOString() },
      description: `Duplicate cron guard for ${dateKey}`,
    },
    create: {
      key: cronSettingKey,
      value: { status: 'COMPLETED', completedAt: now.toISOString() },
      description: `Duplicate cron guard for ${dateKey}`,
    },
  });

  if (summary.totalDistributedUsdt > 0) {
    const memberIds = activeMembers.map((m) => m.id);
    emitUsersUpdate(memberIds, 'settlement:completed', {
      dateKey,
      totalDistributedUsdt: summary.totalDistributedUsdt,
      dailySalaryPaidUsdt,
      matchingPaidUsdt,
      vipPaidUsdt,
      diamondPaidUsdt,
    });
    emitUsersUpdate(memberIds, 'income:credited', {
      source: 'DAILY_SETTLEMENT',
      dateKey,
    });
  }
  emitAdminUpdate('dashboard:refresh', {
    reason: 'DAILY_SETTLEMENT',
    dateKey,
    totalDistributedUsdt: summary.totalDistributedUsdt,
  });

  const simTag = summary.isSimulated ? ' [SIM]' : '';
  sendAdminAlert(
    [
      `<b>12:00 AM Daily Settlement Complete${simTag}</b>`,
      `• Date: <code>${escapeHtml(dateKey)}</code>`,
      `• Total Distributed: <b>$${summary.totalDistributedUsdt.toFixed(2)} USDT</b>`,
      `• Growth Reward: $${dailySalaryPaidUsdt.toFixed(2)} (${dailySalaryMembersPaid} users)`,
      `• Matching (20L): $${matchingPaidUsdt.toFixed(2)} (${matchingMembersPaid} users)`,
      `• VIP Pool: $${vipPaidUsdt.toFixed(2)} (${vipMembersPaid} users)`,
      `• Diamond / King: $${diamondPaidUsdt.toFixed(2)} (${diamondMembersPaid} users)`,
    ].join('\n')
  );
  if (!summary.isSimulated && summary.totalDistributedUsdt > 0) {
    sendChannelPost(
      [
        `<b>Daily Rewards Distributed (${escapeHtml(dateKey)})</b>`,
        `• Total Paid Out: <b>$${summary.totalDistributedUsdt.toFixed(2)} USDT</b>`,
        `• Growth Reward: <b>$${dailySalaryPaidUsdt.toFixed(2)}</b>`,
        `• Matching Pool: <b>$${matchingPaidUsdt.toFixed(2)}</b>`,
        `• VIP &amp; Diamond Pools: <b>$${(vipPaidUsdt + diamondPaidUsdt).toFixed(2)}</b>`,
      ].join('\n')
    );
  }

  return summary;
}

export async function getLastDailySettlementSummary(): Promise<DailySettlementSummary | null> {
  if (!isDatabaseConfigured()) return null;
  const row = await prisma.systemSetting.findUnique({
    where: { key: 'daily_settlement_last_run' },
  });
  return (row?.value as unknown as DailySettlementSummary) ?? null;
}
