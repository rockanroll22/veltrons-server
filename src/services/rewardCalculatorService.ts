import type { BodhDynamicRuleConfig } from '../types/rules';

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function calculateTopupSplit(amountUsdt: number, config: BodhDynamicRuleConfig) {
  const salaryWallet = round2((amountUsdt * config.topupSplit.salaryWalletPct) / 100);
  const systemPool = round2((amountUsdt * config.topupSplit.systemDistributionPct) / 100);
  const globalTeamTotal = round2((systemPool * config.systemPoolSplit.globalTeamPct) / 100);
  const totalGlobalLevels = Math.max(
    1,
    config.globalTeam.uplineLevels + config.globalTeam.downlineLevels
  );
  const globalUplinePool = round2(
    (globalTeamTotal * config.globalTeam.uplineLevels) / totalGlobalLevels
  );
  const globalDownlinePool = round2(globalTeamTotal - globalUplinePool);

  return {
    amountUsdt,
    salaryWallet,
    systemPool,
    pools: {
      matching: round2((systemPool * config.systemPoolSplit.matchingPct) / 100),
      globalTeam: globalTeamTotal,
      globalTeamSplit: {
        uplineLevels: config.globalTeam.uplineLevels,
        downlineLevels: config.globalTeam.downlineLevels,
        ratePerLevelPct: config.globalTeam.ratePerLevelPct,
        uplinePool: globalUplinePool,
        downlinePool: globalDownlinePool,
      },
      levelIncome: round2((systemPool * config.systemPoolSplit.levelIncomePct) / 100),
      vipPool: round2((systemPool * config.systemPoolSplit.vipPoolPct) / 100),
      diamondPool: round2((systemPool * config.systemPoolSplit.diamondPoolPct) / 100),
    },
  };
}

export function applyDailyCapAndExcess(
  calculatedIncomeUsdt: number,
  dailyLimitUsdt: number,
  config: BodhDynamicRuleConfig
) {
  if (calculatedIncomeUsdt <= dailyLimitUsdt) {
    return {
      totalCalculated: round2(calculatedIncomeUsdt),
      dailyLimit: dailyLimitUsdt,
      mainWalletCredit: round2(calculatedIncomeUsdt),
      excessAmount: 0,
      excessToSystem: 0,
      excessToSalary: 0,
    };
  }

  const excess = round2(calculatedIncomeUsdt - dailyLimitUsdt);
  const excessToSystem = round2((excess * config.excessSplit.systemDistributionPct) / 100);
  const excessToSalary = round2((excess * config.excessSplit.salaryWalletPct) / 100);

  return {
    totalCalculated: round2(calculatedIncomeUsdt),
    dailyLimit: dailyLimitUsdt,
    mainWalletCredit: dailyLimitUsdt,
    excessAmount: excess,
    excessToSystem,
    excessToSalary,
  };
}

export function calculateDiamondCombinedIncome(params: {
  diamondPoolIncome: number;
  otherEligibleIncome: number;
  tier: 'DIAMOND' | 'DOUBLE_DIAMOND' | 'TRIPLE_DIAMOND';
  config: BodhDynamicRuleConfig;
}) {
  const tierConfig = params.config.diamondClub.tiers.find((t) => t.tier === params.tier);
  if (!tierConfig) {
    throw new Error(`UNKNOWN_DIAMOND_TIER: ${params.tier}`);
  }
  const combined = params.diamondPoolIncome + params.otherEligibleIncome;
  return {
    tier: params.tier,
    diamondPoolIncome: round2(params.diamondPoolIncome),
    otherEligibleIncome: round2(params.otherEligibleIncome),
    ...applyDailyCapAndExcess(combined, tierConfig.maxDailyMainWalletUsdt, params.config),
  };
}

export function calculateWithdrawalPreview(amountUsdt: number, config: BodhDynamicRuleConfig) {
  const eligible = amountUsdt >= config.general.minWithdrawalUsdt;
  const payoutGrossUsdt = round2((amountUsdt * config.general.withdrawalPayoutPct) / 100);
  const commissionUsdt = round2(
    (payoutGrossUsdt * config.general.withdrawalCommissionPct) / 100
  );
  const netPayoutUsdt = round2(Math.max(0, payoutGrossUsdt - commissionUsdt));
  const reinvestUsdt = round2((amountUsdt * config.general.withdrawalReinvestPct) / 100);
  const reinvestSplit = reinvestUsdt > 0 ? calculateTopupSplit(reinvestUsdt, config) : null;

  return {
    requestedUsdt: round2(amountUsdt),
    minWithdrawalUsdt: config.general.minWithdrawalUsdt,
    eligible,
    payoutPct: config.general.withdrawalPayoutPct,
    reinvestPct: config.general.withdrawalReinvestPct,
    payoutGrossUsdt,
    commissionPct: config.general.withdrawalCommissionPct,
    commissionUsdt,
    netPayoutUsdt,
    reinvestUsdt,
    reinvestSplit,
  };
}
