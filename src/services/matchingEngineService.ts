import { prisma } from '../lib/prisma';

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function floor4(value: number): number {
  return Math.floor((value + 1e-12) * 10000) / 10000;
}

export interface MatchingLegInput {
  legId: string;
  volumeUsdt: number;
}

export interface SequentialMatchStep {
  powerLegId: string;
  weakerLegId: string;
  powerBeforeUsdt: number;
  weakerBeforeUsdt: number;
  matchedUsdt: number;
  pointsEarned: number;
  powerAfterUsdt: number;
  weakerAfterUsdt: number;
}

export interface SequentialMatchingResult {
  powerLegId: string | null;
  powerLegInitialUsdt: number;
  matchingPoints: number;
  remainingByLeg: Map<string, number>;
  steps: SequentialMatchStep[];
}

export interface MatchingPoolDistribution {
  poolBalanceUsdt: number;
  totalEligiblePoints: number;
  calculatedPointValueUsdt: number;
  actualPointValueUsdt: number;
  totalDistributedUsdt: number;
  heldInPoolUsdt: number;
}

/**
 * Sequential 1:1 Carry-Forward Matching Rule:
 * 1. Highest-volume leg is Power Leg; remaining legs are Weaker Legs sorted descending.
 * 2. Power Leg matches sequentially against Weaker Legs (1 USDT matched = 1 Matching Point).
 * 3. Matched volume is consumed; unmatched volume remains per-leg as Carry Forward.
 */
export function calculateSequentialLegMatching(
  legs: MatchingLegInput[]
): SequentialMatchingResult {
  const remainingByLeg = new Map<string, number>();
  const positiveLegs: { legId: string; volumeUsdt: number }[] = [];

  for (const leg of legs) {
    const cleanVol = round2(Math.max(0, leg.volumeUsdt));
    remainingByLeg.set(leg.legId, cleanVol);
    if (cleanVol > 0) {
      positiveLegs.push({ legId: leg.legId, volumeUsdt: cleanVol });
    }
  }

  if (positiveLegs.length < 2) {
    return {
      powerLegId: positiveLegs[0]?.legId ?? null,
      powerLegInitialUsdt: positiveLegs[0]?.volumeUsdt ?? 0,
      matchingPoints: 0,
      remainingByLeg,
      steps: [],
    };
  }

  positiveLegs.sort((a, b) => b.volumeUsdt - a.volumeUsdt);
  const powerLeg = positiveLegs[0];
  const weakerLegs = positiveLegs.slice(1);

  let powerRemaining = powerLeg.volumeUsdt;
  let matchingPoints = 0;
  const steps: SequentialMatchStep[] = [];

  for (const weaker of weakerLegs) {
    if (powerRemaining <= 0) break;
    const matched = round2(Math.min(powerRemaining, weaker.volumeUsdt));
    if (matched <= 0) continue;

    const powerBefore = powerRemaining;
    const weakerBefore = weaker.volumeUsdt;
    powerRemaining = round2(powerRemaining - matched);
    const weakerAfter = round2(weaker.volumeUsdt - matched);
    matchingPoints = round2(matchingPoints + matched);

    remainingByLeg.set(powerLeg.legId, powerRemaining);
    remainingByLeg.set(weaker.legId, weakerAfter);

    steps.push({
      powerLegId: powerLeg.legId,
      weakerLegId: weaker.legId,
      powerBeforeUsdt: powerBefore,
      weakerBeforeUsdt: weakerBefore,
      matchedUsdt: matched,
      pointsEarned: matched,
      powerAfterUsdt: powerRemaining,
      weakerAfterUsdt: weakerAfter,
    });
  }

  return {
    powerLegId: powerLeg.legId,
    powerLegInitialUsdt: powerLeg.volumeUsdt,
    matchingPoints,
    remainingByLeg,
    steps,
  };
}

/**
 * Computes Matching Point payout value capped at $1.00/point (default).
 * Any unpaid pool balance remains in MATCHING_POOL for future settlements.
 */
export function calculateMatchingPointValue(
  poolBalanceUsdt: number,
  totalEligiblePoints: number,
  maxPointValueUsdt = 1.0
): MatchingPoolDistribution {
  const cleanPool = round2(Math.max(0, poolBalanceUsdt));
  const cleanPoints = round2(Math.max(0, totalEligiblePoints));

  if (cleanPool <= 0 || cleanPoints <= 0) {
    return {
      poolBalanceUsdt: cleanPool,
      totalEligiblePoints: cleanPoints,
      calculatedPointValueUsdt: 0,
      actualPointValueUsdt: 0,
      totalDistributedUsdt: 0,
      heldInPoolUsdt: cleanPool,
    };
  }

  const calculatedPointValue = cleanPool / cleanPoints;
  const actualPointValue = floor4(Math.min(calculatedPointValue, maxPointValueUsdt));
  const totalDistributedUsdt = Math.min(
    cleanPool,
    round2(cleanPoints * actualPointValue)
  );
  const heldInPoolUsdt = round2(Math.max(0, cleanPool - totalDistributedUsdt));

  return {
    poolBalanceUsdt: cleanPool,
    totalEligiblePoints: cleanPoints,
    calculatedPointValueUsdt: Math.round(calculatedPointValue * 10000) / 10000,
    actualPointValueUsdt: actualPointValue,
    totalDistributedUsdt,
    heldInPoolUsdt,
  };
}

export interface SettleMatchingPoolParams {
  dateKey: string;
  now: Date;
  activeMembers: { id: string }[];
  childrenMap: Map<string, string[]>;
  matchingPoolWalletId: string;
  matchingPoolBal: number;
  creditUserMatchingIncome: (params: {
    userId: string;
    grossAmount: number;
    description: string;
    idempotencyKey: string;
    metadata: Record<string, unknown>;
  }) => Promise<number>;
}

const MATCHING_LAST_SETTLED_KEY = 'matching_last_settled_at';

export const MAX_MATCHING_TREE_DEPTH = 20;

/**
 * Computes total fresh business volume in a leg starting at rootId (depth = 1),
 * strictly capped at maxDepth levels below the owning user (default: 20 levels).
 */
export function computeSubtreeVolumeWithinDepth(
  rootId: string,
  childrenMap: Map<string, string[]>,
  freshMemberVolume: Map<string, number>,
  maxDepth = MAX_MATCHING_TREE_DEPTH
): number {
  if (maxDepth <= 0) return 0;

  let sum = 0;
  const queue: { id: string; depth: number }[] = [{ id: rootId, depth: 1 }];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    sum = round2(sum + (freshMemberVolume.get(cur.id) ?? 0));
    if (cur.depth >= maxDepth) continue;
    for (const childId of childrenMap.get(cur.id) ?? []) {
      queue.push({ id: childId, depth: cur.depth + 1 });
    }
  }
  return sum;
}

/**
 * Settles the daily MATCHING_POOL using per-leg Sequential Carry-Forward Matching
 * and a $1.00 maximum payout per Matching Point.
 */
export async function settleSequentialMatchingPool(
  params: SettleMatchingPoolParams
): Promise<{ matchingMembersPaid: number; matchingPaidUsdt: number }> {
  const {
    dateKey,
    now,
    activeMembers,
    childrenMap,
    matchingPoolWalletId,
    matchingPoolBal,
    creditUserMatchingIncome,
  } = params;

  const setting = await prisma.systemSetting.findUnique({
    where: { key: MATCHING_LAST_SETTLED_KEY },
  });
  const sinceDate =
    setting?.value && typeof (setting.value as { settledAt?: string }).settledAt === 'string'
      ? new Date((setting.value as { settledAt: string }).settledAt)
      : new Date(0);

  const [newOrders, newReinvests, existingLegBalances] = await Promise.all([
    prisma.packageOrder.findMany({
      where: {
        status: 'CONFIRMED',
        confirmedAt: { gt: sinceDate, lte: now },
      },
      select: { userId: true, amountUsdt: true },
    }),
    prisma.withdrawalRequest.findMany({
      where: {
        status: { in: ['BROADCASTED', 'CONFIRMED'] },
        createdAt: { gt: sinceDate, lte: now },
      },
      select: { userId: true, amountUsdt: true },
    }),
    prisma.matchingLegBalance.findMany(),
  ]);

  // Aggregate fresh business volume per individual member in (sinceDate, now]
  const freshMemberVolume = new Map<string, number>();
  for (const o of newOrders) {
    freshMemberVolume.set(
      o.userId,
      round2((freshMemberVolume.get(o.userId) ?? 0) + Number(o.amountUsdt))
    );
  }
  for (const w of newReinvests) {
    freshMemberVolume.set(
      w.userId,
      round2((freshMemberVolume.get(w.userId) ?? 0) + round2(Number(w.amountUsdt) * 0.5))
    );
  }

  // Compute total subtree fresh volume starting at any legRootId, capped at 20 tree levels (memoized)
  const subtreeFreshCache = new Map<string, number>();
  const getSubtreeFreshVolume = (
    rootId: string,
    maxDepth = MAX_MATCHING_TREE_DEPTH
  ): number => {
    const cacheKey = `${rootId}:${maxDepth}`;
    const cached = subtreeFreshCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const sum = computeSubtreeVolumeWithinDepth(
      rootId,
      childrenMap,
      freshMemberVolume,
      maxDepth
    );
    subtreeFreshCache.set(cacheKey, sum);
    return sum;
  };

  const carryMap = new Map<string, { carryForwardUsdt: number; lastSettledDateKey: string | null }>();
  for (const row of existingLegBalances) {
    carryMap.set(`${row.userId}:${row.legUserId}`, {
      carryForwardUsdt: Number(row.carryForwardUsdt),
      lastSettledDateKey: row.lastSettledDateKey,
    });
  }

  const userResults: {
    userId: string;
    result: SequentialMatchingResult;
    legIds: string[];
  }[] = [];
  let totalEligiblePoints = 0;

  for (const m of activeMembers) {
    const directLegs = childrenMap.get(m.id) ?? [];
    if (directLegs.length === 0) continue;

    // Idempotency: skip if this user's legs were already matched for dateKey
    const alreadySettledToday = directLegs.some(
      (legId) => carryMap.get(`${m.id}:${legId}`)?.lastSettledDateKey === dateKey
    );
    if (alreadySettledToday) continue;

    const legInputs: MatchingLegInput[] = directLegs.map((legId) => {
      const prevCarry = carryMap.get(`${m.id}:${legId}`)?.carryForwardUsdt ?? 0;
      const newVol = getSubtreeFreshVolume(legId);
      return {
        legId,
        volumeUsdt: round2(prevCarry + newVol),
      };
    });

    const result = calculateSequentialLegMatching(legInputs);
    userResults.push({ userId: m.id, result, legIds: directLegs });
    if (result.matchingPoints > 0) {
      totalEligiblePoints = round2(totalEligiblePoints + result.matchingPoints);
    }
  }

  const dist = calculateMatchingPointValue(matchingPoolBal, totalEligiblePoints, 1.0);

  let matchingMembersPaid = 0;
  let matchingPaidUsdt = 0;

  // Persist updated per-leg Carry Forward balances and credit Matching Pool payouts
  for (const item of userResults) {
    for (const legId of item.legIds) {
      const remaining = item.result.remainingByLeg.get(legId) ?? 0;
      await prisma.matchingLegBalance.upsert({
        where: { userId_legUserId: { userId: item.userId, legUserId: legId } },
        update: { carryForwardUsdt: remaining, lastSettledDateKey: dateKey },
        create: {
          userId: item.userId,
          legUserId: legId,
          carryForwardUsdt: remaining,
          lastSettledDateKey: dateKey,
        },
      });
    }

    if (item.result.matchingPoints > 0 && dist.actualPointValueUsdt > 0) {
      const payout = round2(item.result.matchingPoints * dist.actualPointValueUsdt);
      const remainingPoolAllowance = round2(matchingPoolBal - matchingPaidUsdt);
      const safePayout = Math.min(payout, remainingPoolAllowance);
      if (safePayout >= 0.01) {
        const paid = await creditUserMatchingIncome({
          userId: item.userId,
          grossAmount: safePayout,
          description: `Matching Pool (${item.result.matchingPoints} pts @ $${dist.actualPointValueUsdt.toFixed(2)}/pt, ${dateKey})`,
          idempotencyKey: `MATCHING-${dateKey}-${item.userId}`,
          metadata: {
            dateKey,
            matchingPoints: item.result.matchingPoints,
            pointValueUsdt: dist.actualPointValueUsdt,
            calculatedPointValueUsdt: dist.calculatedPointValueUsdt,
            powerLegId: item.result.powerLegId,
            steps: item.result.steps,
          },
        });
        if (paid > 0) {
          matchingMembersPaid += 1;
          matchingPaidUsdt = round2(matchingPaidUsdt + paid);
        }
      }
    }
  }

  // Advance matching window timestamp so new business is never double-counted
  if (userResults.length > 0 || newOrders.length > 0 || newReinvests.length > 0) {
    await prisma.systemSetting.upsert({
      where: { key: MATCHING_LAST_SETTLED_KEY },
      update: {
        value: { settledAt: now.toISOString(), dateKey },
        description: 'Timestamp of last Sequential Carry-Forward Matching settlement',
      },
      create: {
        key: MATCHING_LAST_SETTLED_KEY,
        value: { settledAt: now.toISOString(), dateKey },
        description: 'Timestamp of last Sequential Carry-Forward Matching settlement',
      },
    });
  }

  void matchingPoolWalletId;
  return { matchingMembersPaid, matchingPaidUsdt };
}
