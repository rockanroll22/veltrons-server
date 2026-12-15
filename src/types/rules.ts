import { z } from 'zod';

export type UserType = 'USER' | 'ACTIVE_PACKAGE_USER' | 'ADMIN' | 'SUPER_ADMIN' | 'DEVELOPER';

export const salarySlabSchema = z.object({
  qualificationUsdt: z.number().nonnegative(),
  dailySalaryUsdt: z.number().nonnegative(),
});

export const salaryAchieverRuleSchema = z.object({
  ownDailySalaryUsdt: z.number().positive(),
  requiredAchievers: z.number().int().positive(),
  eachAchieverSalaryUsdt: z.number().positive(),
  differentLegs: z.number().int().positive(),
});

export const vipTierSchema = z.object({
  level: z.number().int().min(1).max(5),
  name: z.string().min(1),
  requiredAchievers: z.number().int().positive(),
  eachAchieverSalaryUsdt: z.number().positive(),
  differentLegs: z.number().int().positive(),
  maxDailyUsdt: z.number().positive(),
  totalRewardUsdt: z.number().positive(),
});

export const diamondTierSchema = z.object({
  tier: z.enum(['DIAMOND', 'DOUBLE_DIAMOND', 'TRIPLE_DIAMOND']),
  name: z.string().min(1),
  directVip5Required: z.number().int().positive(),
  differentLegs: z.number().int().positive(),
  poolAllocationPct: z.number().nonnegative().max(100),
  maxDailyMainWalletUsdt: z.number().positive(),
});

export const levelRateSchema = z.object({
  level: z.number().int().min(1).max(9),
  ratePct: z.number().nonnegative().max(100),
});

export const bodhDynamicRuleConfigSchema = z
  .object({
    simulationOnly: z.boolean(),
    general: z.object({
      registrationMinUsdt: z.number().positive(),
      minTopupUsdt: z.number().positive(),
      minWithdrawalUsdt: z.number().positive(),
      withdrawalCommissionPct: z.number().min(0).max(50),
      withdrawalPayoutPct: z.number().min(1).max(100),
      withdrawalReinvestPct: z.number().min(0).max(99),
      normalDailyMainWalletCapUsdt: z.number().positive(),
    }),
    topupSplit: z.object({
      salaryWalletPct: z.number().min(0).max(100),
      systemDistributionPct: z.number().min(0).max(100),
    }),
    systemPoolSplit: z.object({
      matchingPct: z.number().min(0).max(100),
      globalTeamPct: z.number().min(0).max(100),
      levelIncomePct: z.number().min(0).max(100),
      vipPoolPct: z.number().min(0).max(100),
      diamondPoolPct: z.number().min(0).max(100),
    }),
    normalIncomeSplit: z.object({
      mainWalletPct: z.number().min(0).max(100),
      systemDistributionPct: z.number().min(0).max(100),
      salaryWalletPct: z.number().min(0).max(100),
    }),
    excessSplit: z.object({
      systemDistributionPct: z.number().min(0).max(100),
      salaryWalletPct: z.number().min(0).max(100),
    }),
    globalTeam: z.object({
      uplineLevels: z.number().int().min(0).max(50),
      downlineLevels: z.number().int().min(0).max(50),
      ratePerLevelPct: z.number().min(0).max(20),
    }),
    levelIncome: z.object({
      levels: z.array(levelRateSchema).min(1),
      directLegUnlock: z.object({
        oneLegMaxLevel: z.number().int().min(1),
        twoLegsMaxLevel: z.number().int().min(1),
        threeLegsMaxLevel: z.number().int().min(1),
      }),
    }),
    salaryCycle: z.object({
      cycleDays: z.number().int().positive(),
      continuationMultiplier: z.number().positive(),
      slabs: z.array(salarySlabSchema).min(1),
      achieverRules: z.array(salaryAchieverRuleSchema).min(1),
    }),
    vipClub: z.array(vipTierSchema).min(1),
    diamondClub: z.object({
      closedLoopFallback: z.boolean(),
      tiers: z.array(diamondTierSchema).min(1),
    }),
  })
  .superRefine((data, ctx) => {
    const topupSum = data.topupSplit.salaryWalletPct + data.topupSplit.systemDistributionPct;
    if (Math.abs(topupSum - 100) > 0.001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'topupSplit percentages must sum to 100%',
        path: ['topupSplit'],
      });
    }
    const poolSum =
      data.systemPoolSplit.matchingPct +
      data.systemPoolSplit.globalTeamPct +
      data.systemPoolSplit.levelIncomePct +
      data.systemPoolSplit.vipPoolPct +
      data.systemPoolSplit.diamondPoolPct;
    if (Math.abs(poolSum - 100) > 0.001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'systemPoolSplit percentages must sum to 100%',
        path: ['systemPoolSplit'],
      });
    }
    const normalSum =
      data.normalIncomeSplit.mainWalletPct +
      data.normalIncomeSplit.systemDistributionPct +
      data.normalIncomeSplit.salaryWalletPct;
    if (Math.abs(normalSum - 100) > 0.001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'normalIncomeSplit percentages must sum to 100%',
        path: ['normalIncomeSplit'],
      });
    }
    const excessSum =
      data.excessSplit.systemDistributionPct + data.excessSplit.salaryWalletPct;
    if (Math.abs(excessSum - 100) > 0.001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'excessSplit percentages must sum to 100%',
        path: ['excessSplit'],
      });
    }
    const wdSum = data.general.withdrawalPayoutPct + data.general.withdrawalReinvestPct;
    if (Math.abs(wdSum - 100) > 0.001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'withdrawalPayoutPct + withdrawalReinvestPct must sum to 100%',
        path: ['general'],
      });
    }
  });

export type BodhDynamicRuleConfig = z.infer<typeof bodhDynamicRuleConfigSchema>;

export const DEFAULT_BODH_RULE_CONFIG: BodhDynamicRuleConfig = {
  simulationOnly: false,
  general: {
    registrationMinUsdt: 10,
    minTopupUsdt: 5,
    minWithdrawalUsdt: 5,
    withdrawalCommissionPct: 0,
    withdrawalPayoutPct: 50,
    withdrawalReinvestPct: 50,
    normalDailyMainWalletCapUsdt: 1000,
  },
  topupSplit: {
    salaryWalletPct: 40,
    systemDistributionPct: 60,
  },
  systemPoolSplit: {
    matchingPct: 30,
    globalTeamPct: 37.5,
    levelIncomePct: 15,
    vipPoolPct: 10,
    diamondPoolPct: 7.5,
  },
  normalIncomeSplit: {
    mainWalletPct: 50,
    systemDistributionPct: 30,
    salaryWalletPct: 20,
  },
  excessSplit: {
    systemDistributionPct: 60,
    salaryWalletPct: 40,
  },
  globalTeam: {
    uplineLevels: 15,
    downlineLevels: 15,
    ratePerLevelPct: 1.25,
  },
  levelIncome: {
    levels: [
      { level: 1, ratePct: 5.0 },
      { level: 2, ratePct: 2.5 },
      { level: 3, ratePct: 2.5 },
      { level: 4, ratePct: 1.25 },
      { level: 5, ratePct: 1.25 },
      { level: 6, ratePct: 0.75 },
      { level: 7, ratePct: 0.75 },
      { level: 8, ratePct: 0.5 },
      { level: 9, ratePct: 0.5 },
    ],
    directLegUnlock: {
      oneLegMaxLevel: 3,
      twoLegsMaxLevel: 6,
      threeLegsMaxLevel: 9,
    },
  },
  salaryCycle: {
    cycleDays: 180,
    continuationMultiplier: 1.5,
    slabs: [
      { qualificationUsdt: 10, dailySalaryUsdt: 0.5 },
      { qualificationUsdt: 25, dailySalaryUsdt: 1 },
      { qualificationUsdt: 50, dailySalaryUsdt: 2 },
      { qualificationUsdt: 100, dailySalaryUsdt: 3 },
      { qualificationUsdt: 200, dailySalaryUsdt: 5 },
      { qualificationUsdt: 500, dailySalaryUsdt: 10 },
      { qualificationUsdt: 1000, dailySalaryUsdt: 15 },
      { qualificationUsdt: 2000, dailySalaryUsdt: 30 },
      { qualificationUsdt: 5000, dailySalaryUsdt: 50 },
      { qualificationUsdt: 10000, dailySalaryUsdt: 80 },
      { qualificationUsdt: 20000, dailySalaryUsdt: 150 },
      { qualificationUsdt: 50000, dailySalaryUsdt: 200 },
      { qualificationUsdt: 100000, dailySalaryUsdt: 300 },
      { qualificationUsdt: 200000, dailySalaryUsdt: 400 },
      { qualificationUsdt: 500000, dailySalaryUsdt: 500 },
      { qualificationUsdt: 1000000, dailySalaryUsdt: 1000 },
    ],
    achieverRules: [
      { ownDailySalaryUsdt: 15, requiredAchievers: 3, eachAchieverSalaryUsdt: 2, differentLegs: 3 },
      { ownDailySalaryUsdt: 30, requiredAchievers: 3, eachAchieverSalaryUsdt: 3, differentLegs: 3 },
      { ownDailySalaryUsdt: 50, requiredAchievers: 3, eachAchieverSalaryUsdt: 5, differentLegs: 3 },
      { ownDailySalaryUsdt: 80, requiredAchievers: 3, eachAchieverSalaryUsdt: 10, differentLegs: 3 },
      { ownDailySalaryUsdt: 150, requiredAchievers: 3, eachAchieverSalaryUsdt: 15, differentLegs: 3 },
      { ownDailySalaryUsdt: 200, requiredAchievers: 3, eachAchieverSalaryUsdt: 30, differentLegs: 3 },
      { ownDailySalaryUsdt: 300, requiredAchievers: 3, eachAchieverSalaryUsdt: 50, differentLegs: 3 },
      { ownDailySalaryUsdt: 400, requiredAchievers: 3, eachAchieverSalaryUsdt: 80, differentLegs: 3 },
      { ownDailySalaryUsdt: 500, requiredAchievers: 3, eachAchieverSalaryUsdt: 150, differentLegs: 3 },
      { ownDailySalaryUsdt: 1000, requiredAchievers: 3, eachAchieverSalaryUsdt: 200, differentLegs: 3 },
    ],
  },
  vipClub: [
    { level: 1, name: 'VIP-1', requiredAchievers: 5, eachAchieverSalaryUsdt: 10, differentLegs: 5, maxDailyUsdt: 50, totalRewardUsdt: 400 },
    { level: 2, name: 'VIP-2', requiredAchievers: 5, eachAchieverSalaryUsdt: 50, differentLegs: 5, maxDailyUsdt: 100, totalRewardUsdt: 1500 },
    { level: 3, name: 'VIP-3', requiredAchievers: 5, eachAchieverSalaryUsdt: 150, differentLegs: 5, maxDailyUsdt: 200, totalRewardUsdt: 5000 },
    { level: 4, name: 'VIP-4', requiredAchievers: 5, eachAchieverSalaryUsdt: 300, differentLegs: 5, maxDailyUsdt: 500, totalRewardUsdt: 25000 },
    { level: 5, name: 'VIP-5', requiredAchievers: 5, eachAchieverSalaryUsdt: 500, differentLegs: 5, maxDailyUsdt: 1000, totalRewardUsdt: 50000 },
  ],
  diamondClub: {
    closedLoopFallback: true,
    tiers: [
      { tier: 'DIAMOND', name: 'Diamond', directVip5Required: 3, differentLegs: 3, poolAllocationPct: 4, maxDailyMainWalletUsdt: 2000 },
      { tier: 'DOUBLE_DIAMOND', name: 'Double Diamond', directVip5Required: 4, differentLegs: 4, poolAllocationPct: 2.5, maxDailyMainWalletUsdt: 3000 },
      { tier: 'TRIPLE_DIAMOND', name: 'Triple Diamond', directVip5Required: 5, differentLegs: 5, poolAllocationPct: 1, maxDailyMainWalletUsdt: 4000 },
    ],
  },
};
