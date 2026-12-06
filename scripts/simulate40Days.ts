import {
  DEFAULT_BODH_RULE_CONFIG,
  type BodhDynamicRuleConfig,
} from '../src/types/rules';
import {
  applyDailyCapAndExcess,
  calculateTopupSplit,
  calculateWithdrawalPreview,
} from '../src/services/rewardCalculatorService';

type PackageMix = 'standard' | 'high_ticket' | 'stress_withdraw';

interface SimUser {
  id: number;
  joinedDay: number;
  sponsorId: number | null;
  directs: number[];
  totalTopupUsdt: number;
  salaryQualificationUsdt: number;
  mainWalletUsdt: number;
  totalEarnedUsdt: number;
  totalWithdrawnRequestedUsdt: number;
  totalWithdrawnNetPayoutUsdt: number;
  totalWithdrawnReinvestedUsdt: number;
  qualifiedDailySalaryUsdt: number;
  vipLevel: number;
  diamondTier: 'NONE' | 'DIAMOND' | 'DOUBLE_DIAMOND' | 'TRIPLE_DIAMOND';
  incomeByType: {
    level: number;
    globalTeam: number;
    matching: number;
    salary: number;
    vip: number;
    diamond: number;
  };
}

function mulberry32(seed: number) {
  let a = seed;
  return function () {
    let t = (a += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickPackageAmount(rand: () => number, mix: PackageMix): number {
  const r = rand();
  if (mix === 'high_ticket') {
    if (r < 0.15) return 10;
    if (r < 0.30) return 25;
    if (r < 0.48) return 50;
    if (r < 0.72) return 100;
    if (r < 0.85) return 250;
    if (r < 0.95) return 500;
    return 1000;
  }
  // Standard realistic mix
  if (r < 0.32) return 10;
  if (r < 0.54) return 25;
  if (r < 0.72) return 50;
  if (r < 0.87) return 100;
  if (r < 0.93) return 174;
  if (r < 0.98) return 500;
  return 1000;
}

function getQualifiedSalarySlab(
  user: SimUser,
  users: SimUser[],
  config: BodhDynamicRuleConfig
): number {
  const bal = user.salaryQualificationUsdt;
  let qualified = 0;
  for (const slab of config.salaryCycle.slabs) {
    if (bal < slab.qualificationUsdt) break;
    // Check achiever rule if one exists for this slab
    const rule = config.salaryCycle.achieverRules.find(
      (r) => r.ownDailySalaryUsdt === slab.dailySalaryUsdt
    );
    if (!rule) {
      qualified = slab.dailySalaryUsdt;
      continue;
    }
    // Check how many direct legs have at least one member with >= eachAchieverSalaryUsdt
    let qualifyingLegs = 0;
    for (const directId of user.directs) {
      if (hasAchieverInSubtree(directId, users, rule.eachAchieverSalaryUsdt)) {
        qualifyingLegs++;
      }
    }
    if (qualifyingLegs >= rule.differentLegs) {
      qualified = slab.dailySalaryUsdt;
    }
  }
  return qualified;
}

function hasAchieverInSubtree(
  rootId: number,
  users: SimUser[],
  minSalary: number,
  visited = new Set<number>()
): boolean {
  if (visited.has(rootId)) return false;
  visited.add(rootId);
  const u = users[rootId];
  if (!u) return false;
  if (u.qualifiedDailySalaryUsdt >= minSalary) return true;
  for (const childId of u.directs) {
    if (hasAchieverInSubtree(childId, users, minSalary, visited)) return true;
  }
  return false;
}

function computeVipLevel(user: SimUser, users: SimUser[], config: BodhDynamicRuleConfig): number {
  let highest = 0;
  for (const tier of config.vipClub) {
    let legs = 0;
    for (const directId of user.directs) {
      if (hasAchieverInSubtree(directId, users, tier.eachAchieverSalaryUsdt)) {
        legs++;
      }
    }
    if (legs >= tier.differentLegs) {
      highest = tier.level;
    }
  }
  return highest;
}

function runSimulation(params: {
  name: string;
  seed: number;
  totalUsers: number;
  days: number;
  mix: PackageMix;
}) {
  const config = DEFAULT_BODH_RULE_CONFIG;
  const rand = mulberry32(params.seed);
  const users: SimUser[] = [];

  // Pool trackers (System 60% pools)
  const pools = {
    matching: 0,
    globalTeam: 0,
    levelIncome: 0,
    vipPool: 0,
    diamondPool: 0,
  };

  // Ledger totals
  let grossTopupInflow = 0;
  let totalTopupCount = 0;
  let totalSalaryWalletAllocated = 0;
  let totalSystemPoolAllocated = 0;

  let totalLevelPaid = 0;
  let totalGlobalTeamPaid = 0;
  let totalMatchingPaid = 0;
  let totalDailySalaryPaid = 0;
  let totalVipPaid = 0;
  let totalDiamondPaid = 0;

  let withdrawalCount = 0;
  let withdrawalRequestedTotal = 0;
  let withdrawalNetPayoutTotal = 0;
  let withdrawalReinvestTotal = 0;

  let excessRecycledToSystem = 0;
  let excessRecycledToSalary = 0;

  function creditMainWallet(user: SimUser, grossAmount: number, kind: keyof SimUser['incomeByType']) {
    if (grossAmount <= 0) return 0;
    const capped = applyDailyCapAndExcess(
      grossAmount,
      config.general.normalDailyMainWalletCapUsdt,
      config
    );
    user.mainWalletUsdt += capped.mainWalletCredit;
    user.totalEarnedUsdt += capped.mainWalletCredit;
    user.incomeByType[kind] += capped.mainWalletCredit;

    if (capped.excessAmount > 0) {
      excessRecycledToSystem += capped.excessToSystem;
      excessRecycledToSalary += capped.excessToSalary;
      user.salaryQualificationUsdt += capped.excessToSalary;
      const exSplit = calculateTopupSplit(
        (capped.excessToSystem / config.topupSplit.systemDistributionPct) * 100,
        config
      );
      pools.matching += exSplit.pools.matching;
      pools.globalTeam += exSplit.pools.globalTeam;
      pools.levelIncome += exSplit.pools.levelIncome;
      pools.vipPool += exSplit.pools.vipPool;
      pools.diamondPool += exSplit.pools.diamondPool;
    }
    return capped.mainWalletCredit;
  }

  function processTopup(user: SimUser, amountUsdt: number, isReinvest = false) {
    if (!isReinvest) {
      grossTopupInflow += amountUsdt;
      totalTopupCount++;
      user.totalTopupUsdt += amountUsdt;
    }

    const split = calculateTopupSplit(amountUsdt, config);
    user.salaryQualificationUsdt += split.salaryWallet;
    totalSalaryWalletAllocated += split.salaryWallet;
    totalSystemPoolAllocated += split.systemPool;

    pools.matching += split.pools.matching;
    pools.globalTeam += split.pools.globalTeam;
    pools.levelIncome += split.pools.levelIncome;
    pools.vipPool += split.pools.vipPool;
    pools.diamondPool += split.pools.diamondPool;

    // 1. L1–L9 Level Income (exact topupService.ts logic)
    let currentSponsorId = user.sponsorId;
    for (let depth = 1; depth <= 9 && currentSponsorId !== null; depth++) {
      const sponsor = users[currentSponsorId];
      const levelCfg = config.levelIncome.levels.find((l) => l.level === depth);
      if (levelCfg && levelCfg.ratePct > 0) {
        const directCount = sponsor.directs.length;
        const maxUnlocked =
          directCount >= 3
            ? config.levelIncome.directLegUnlock.threeLegsMaxLevel
            : directCount >= 2
              ? config.levelIncome.directLegUnlock.twoLegsMaxLevel
              : directCount >= 1
                ? config.levelIncome.directLegUnlock.oneLegMaxLevel
                : 0;

        if (depth <= maxUnlocked) {
          const grossLevel = Math.round(((split.systemPool * levelCfg.ratePct) / 100) * 100) / 100;
          const paid = creditMainWallet(sponsor, grossLevel, 'level');
          pools.levelIncome = Math.max(0, pools.levelIncome - paid);
          totalLevelPaid += paid;
        }
      }
      currentSponsorId = sponsor.sponsorId;
    }

    // 2. Global Team (15 up + 15 down @ 1.25% of systemPool per seat)
    const perSeat = Math.round(((split.systemPool * config.globalTeam.ratePerLevelPct) / 100) * 100) / 100;
    const idx = user.id;
    // 15 upline seats
    for (let up = 1; up <= config.globalTeam.uplineLevels; up++) {
      const targetIdx = idx - up;
      if (targetIdx < 0) break;
      const paid = creditMainWallet(users[targetIdx], perSeat, 'globalTeam');
      pools.globalTeam = Math.max(0, pools.globalTeam - paid);
      totalGlobalTeamPaid += paid;
    }
    // 15 downline seats (existing users above idx if repeat topup)
    for (let down = 1; down <= config.globalTeam.downlineLevels; down++) {
      const targetIdx = idx + down;
      if (targetIdx >= users.length) break;
      const paid = creditMainWallet(users[targetIdx], perSeat, 'globalTeam');
      pools.globalTeam = Math.max(0, pools.globalTeam - paid);
      totalGlobalTeamPaid += paid;
    }

    // 3. Matching Pool (30% of systemPool) -> distributed to direct sponsor if they have >=2 active legs
    if (user.sponsorId !== null) {
      const sponsor = users[user.sponsorId];
      if (sponsor.directs.length >= 2) {
        const matchingShare = Math.min(pools.matching, Math.round(split.pools.matching * 0.5 * 100) / 100);
        if (matchingShare > 0) {
          const paid = creditMainWallet(sponsor, matchingShare, 'matching');
          pools.matching = Math.max(0, pools.matching - paid);
          totalMatchingPaid += paid;
        }
      }
    }
  }

  // Distribute users across 40 days
  const usersPerDayBase = Math.floor(params.totalUsers / params.days);
  let remainder = params.totalUsers % params.days;

  for (let day = 1; day <= params.days; day++) {
    const newToday = usersPerDayBase + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder--;

    for (let k = 0; k < newToday; k++) {
      const id = users.length;
      let sponsorId: number | null = null;
      if (id > 0) {
        // Bias slightly toward active early leaders (first 25% of users) so realistic multi-leg trees form
        if (rand() < 0.45 && users.length > 5) {
          sponsorId = Math.floor(rand() * Math.max(1, Math.floor(users.length * 0.25)));
        } else {
          sponsorId = Math.floor(rand() * users.length);
        }
      }

      const newUser: SimUser = {
        id,
        joinedDay: day,
        sponsorId,
        directs: [],
        totalTopupUsdt: 0,
        salaryQualificationUsdt: 0,
        mainWalletUsdt: 0,
        totalEarnedUsdt: 0,
        totalWithdrawnRequestedUsdt: 0,
        totalWithdrawnNetPayoutUsdt: 0,
        totalWithdrawnReinvestedUsdt: 0,
        qualifiedDailySalaryUsdt: 0,
        vipLevel: 0,
        diamondTier: 'NONE',
        incomeByType: { level: 0, globalTeam: 0, matching: 0, salary: 0, vip: 0, diamond: 0 },
      };

      users.push(newUser);
      if (sponsorId !== null) {
        users[sponsorId].directs.push(id);
      }

      const amt = pickPackageAmount(rand, params.mix);
      processTopup(newUser, amt, false);
    }

    // Repeat top-ups (~1.2% of existing users per day upgrade/top-up)
    for (const u of users) {
      if (u.joinedDay < day && rand() < 0.012) {
        const upgradeAmt = pickPackageAmount(rand, params.mix);
        processTopup(u, upgradeAmt, false);
      }
    }

    // Recompute salary qualifications & VIP levels for all users
    for (const u of users) {
      u.qualifiedDailySalaryUsdt = getQualifiedSalarySlab(u, users, config);
      u.vipLevel = computeVipLevel(u, users, config);
    }

    // Daily Salary Payouts (from Salary Qualification / System reserves)
    for (const u of users) {
      if (u.qualifiedDailySalaryUsdt > 0) {
        const paid = creditMainWallet(u, u.qualifiedDailySalaryUsdt, 'salary');
        totalDailySalaryPaid += paid;
      }
    }

    // Daily VIP Pool Distribution (distributes up to 25% of current VIP Pool each day among VIP achievers)
    const vipAchievers = users.filter((u) => u.vipLevel > 0);
    if (vipAchievers.length > 0 && pools.vipPool > 1) {
      const distributable = Math.round(pools.vipPool * 0.25 * 100) / 100;
      const perVip = Math.round((distributable / vipAchievers.length) * 100) / 100;
      for (const v of vipAchievers) {
        const tierCfg = config.vipClub.find((t) => t.level === v.vipLevel)!;
        const cappedVip = Math.min(perVip, tierCfg.maxDailyUsdt);
        if (cappedVip > 0) {
          const paid = creditMainWallet(v, cappedVip, 'vip');
          pools.vipPool = Math.max(0, pools.vipPool - paid);
          totalVipPaid += paid;
        }
      }
    }

    // Daily Withdrawals (50% payout / 50% auto-reinvest 40:60)
    const withdrawProb = params.mix === 'stress_withdraw' ? 0.55 : 0.22;
    for (const u of users) {
      if (u.mainWalletUsdt >= config.general.minWithdrawalUsdt && rand() < withdrawProb) {
        // Withdraw 70%-100% of available Main Wallet
        const reqAmt =
          Math.round(u.mainWalletUsdt * (0.7 + rand() * 0.3) * 100) / 100;
        if (reqAmt < config.general.minWithdrawalUsdt) continue;

        const preview = calculateWithdrawalPreview(reqAmt, config);
        if (!preview.eligible) continue;

        u.mainWalletUsdt = Math.round((u.mainWalletUsdt - reqAmt) * 100) / 100;
        u.totalWithdrawnRequestedUsdt += preview.requestedUsdt;
        u.totalWithdrawnNetPayoutUsdt += preview.netPayoutUsdt;
        u.totalWithdrawnReinvestedUsdt += preview.reinvestUsdt;

        withdrawalCount++;
        withdrawalRequestedTotal += preview.requestedUsdt;
        withdrawalNetPayoutTotal += preview.netPayoutUsdt;
        withdrawalReinvestTotal += preview.reinvestUsdt;

        // 50% Auto-Reinvest back through 40:60!
        if (preview.reinvestUsdt > 0) {
          processTopup(u, preview.reinvestUsdt, true);
        }
      }
    }
  }

  // Summary metrics
  const totalMainWalletUnclaimed = users.reduce((s, u) => s + u.mainWalletUsdt, 0);
  const totalMemberEarningsCredited = users.reduce((s, u) => s + u.totalEarnedUsdt, 0);
  const totalSystemPoolsRemaining =
    pools.matching + pools.globalTeam + pools.levelIncome + pools.vipPool + pools.diamondPool;
  const cashInHandTreasury = grossTopupInflow - withdrawalNetPayoutTotal;
  const netReserveAfterUserBalances = cashInHandTreasury - totalMainWalletUnclaimed;

  // Achievement counts
  const slabCounts: Record<number, number> = {};
  for (const u of users) {
    slabCounts[u.qualifiedDailySalaryUsdt] = (slabCounts[u.qualifiedDailySalaryUsdt] || 0) + 1;
  }
  const vipCounts: Record<number, number> = {};
  for (const u of users) {
    if (u.vipLevel > 0) vipCounts[u.vipLevel] = (vipCounts[u.vipLevel] || 0) + 1;
  }
  const levelUnlockCounts = {
    l1to3: users.filter((u) => u.directs.length >= 1).length,
    l1to6: users.filter((u) => u.directs.length >= 2).length,
    l1to9: users.filter((u) => u.directs.length >= 3).length,
  };

  return {
    name: params.name,
    totalUsers: users.length,
    days: params.days,
    totalTopupCount,
    grossTopupInflow: round2(grossTopupInflow),
    totalSalaryWalletAllocated: round2(totalSalaryWalletAllocated),
    totalSystemPoolAllocated: round2(totalSystemPoolAllocated),
    incomeBreakdown: {
      levelIncomePaid: round2(totalLevelPaid),
      globalTeamPaid: round2(totalGlobalTeamPaid),
      matchingPaid: round2(totalMatchingPaid),
      dailySalaryPaid: round2(totalDailySalaryPaid),
      vipPoolPaid: round2(totalVipPaid),
      diamondPoolPaid: round2(totalDiamondPaid),
      totalMemberEarningsCredited: round2(totalMemberEarningsCredited),
    },
    withdrawals: {
      count: withdrawalCount,
      requestedTotal: round2(withdrawalRequestedTotal),
      netCashPaidOut: round2(withdrawalNetPayoutTotal),
      autoReinvested40_60: round2(withdrawalReinvestTotal),
    },
    companyCashflow: {
      grossInflowUsdt: round2(grossTopupInflow),
      actualCashPaidOutUsdt: round2(withdrawalNetPayoutTotal),
      cashInHandUsdt: round2(cashInHandTreasury),
      unclaimedMemberMainWalletsUsdt: round2(totalMainWalletUnclaimed),
      netTreasuryAfterMemberLiabilitiesUsdt: round2(netReserveAfterUserBalances),
      remainingSystemPools: {
        matching: round2(pools.matching),
        globalTeam: round2(pools.globalTeam),
        levelIncome: round2(pools.levelIncome),
        vipPool: round2(pools.vipPool),
        diamondPool: round2(pools.diamondPool),
        total: round2(totalSystemPoolsRemaining),
      },
      excessRecycledToSystem: round2(excessRecycledToSystem),
      excessRecycledToSalary: round2(excessRecycledToSalary),
    },
    achievements: {
      levelUnlockCounts,
      salarySlabs: slabCounts,
      vipCounts,
    },
  };
}

function round2(n: number) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

const runs = [
  runSimulation({
    name: 'Run 1: Standard Realistic (600 Users, 40 Days)',
    seed: 101,
    totalUsers: 600,
    days: 40,
    mix: 'standard',
  }),
  runSimulation({
    name: 'Run 2: High-Ticket Leader Growth (600 Users, 40 Days)',
    seed: 202,
    totalUsers: 600,
    days: 40,
    mix: 'high_ticket',
  }),
  runSimulation({
    name: 'Run 3: High-Withdrawal Stress Test (600 Users, 40 Days)',
    seed: 303,
    totalUsers: 600,
    days: 40,
    mix: 'stress_withdraw',
  }),
];

console.log(JSON.stringify(runs, null, 2));
