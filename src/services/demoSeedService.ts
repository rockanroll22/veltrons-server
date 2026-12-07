import crypto from 'node:crypto';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import { getSettlementDateKey, runDailyMidnightSettlement } from './dailySettlementService';
import { signAuthToken } from './jwtService';
import { ensureSystemPoolWallets, ensureUserWallets, postLedgerTransaction } from './ledgerService';
import { calculateWithdrawalPreview } from './rewardCalculatorService';
import { getActiveRuleVersion } from './ruleConfigService';
import { processSimulatedTopup } from './topupService';

export interface DemoUserBlueprint {
  index: number;
  memberCode: string;
  walletAddress: string;
  sponsorCode: string | null;
  joinDay: number; // 1..20
  initialAmountUsdt: number;
  upgradeDay?: number;
  upgradeAmountUsdt?: number;
  label: string;
}

export const DEMO_USER_BLUEPRINTS: DemoUserBlueprint[] = [
  {
    index: 1,
    memberCode: 'VELT-DEMO01',
    walletAddress: '0xde01000000000000000000000000000000000001',
    sponsorCode: null,
    joinDay: 1,
    initialAmountUsdt: 500,
    upgradeDay: 10,
    upgradeAmountUsdt: 500,
    label: 'Root Leader (3 Direct Legs, $1,000 Total)',
  },
  {
    index: 2,
    memberCode: 'VELT-DEMO02',
    walletAddress: '0xde02000000000000000000000000000000000002',
    sponsorCode: 'VELT-DEMO01',
    joinDay: 2,
    initialAmountUsdt: 100,
    label: 'Leg 1 Leader (3 Directs, $100 Core)',
  },
  {
    index: 3,
    memberCode: 'VELT-DEMO03',
    walletAddress: '0xde03000000000000000000000000000000000003',
    sponsorCode: 'VELT-DEMO01',
    joinDay: 3,
    initialAmountUsdt: 174,
    label: 'Leg 2 Leader (2 Directs, $174 Custom)',
  },
  {
    index: 4,
    memberCode: 'VELT-DEMO04',
    walletAddress: '0xde04000000000000000000000000000000000004',
    sponsorCode: 'VELT-DEMO01',
    joinDay: 5,
    initialAmountUsdt: 50,
    label: 'Leg 3 Builder (1 Direct, $50)',
  },
  {
    index: 5,
    memberCode: 'VELT-DEMO05',
    walletAddress: '0xde05000000000000000000000000000000000005',
    sponsorCode: 'VELT-DEMO02',
    joinDay: 7,
    initialAmountUsdt: 250,
    label: 'L2 Member under DEMO02 ($250)',
  },
  {
    index: 6,
    memberCode: 'VELT-DEMO06',
    walletAddress: '0xde06000000000000000000000000000000000006',
    sponsorCode: 'VELT-DEMO02',
    joinDay: 9,
    initialAmountUsdt: 100,
    label: 'L2 Member under DEMO02 ($100)',
  },
  {
    index: 7,
    memberCode: 'VELT-DEMO07',
    walletAddress: '0xde07000000000000000000000000000000000007',
    sponsorCode: 'VELT-DEMO02',
    joinDay: 11,
    initialAmountUsdt: 25,
    label: 'L2 Member under DEMO02 ($25)',
  },
  {
    index: 8,
    memberCode: 'VELT-DEMO08',
    walletAddress: '0xde08000000000000000000000000000000000008',
    sponsorCode: 'VELT-DEMO03',
    joinDay: 13,
    initialAmountUsdt: 100,
    label: 'L2 Member under DEMO03 ($100)',
  },
  {
    index: 9,
    memberCode: 'VELT-DEMO09',
    walletAddress: '0xde09000000000000000000000000000000000009',
    sponsorCode: 'VELT-DEMO03',
    joinDay: 16,
    initialAmountUsdt: 50,
    label: 'L2 Member under DEMO03 ($50)',
  },
  {
    index: 10,
    memberCode: 'VELT-DEMO10',
    walletAddress: '0xde10000000000000000000000000000000000010',
    sponsorCode: 'VELT-DEMO04',
    joinDay: 18,
    initialAmountUsdt: 10,
    label: 'L2 Starter under DEMO04 ($10)',
  },
];

async function upsertDemoUserWithDate(
  bp: DemoUserBlueprint,
  joinedAt: Date,
  sponsorUserId: string | null
) {
  const existing = await prisma.user.findUnique({
    where: { memberCode: bp.memberCode },
  });
  if (existing) {
    return existing;
  }

  return prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        memberCode: bp.memberCode,
        referralCode: bp.walletAddress,
        email: `${bp.memberCode.toLowerCase()}@demo.veltrons.io`,
        passwordHash: 'WALLET_ONLY_AUTH',
        status: 'ACTIVE',
        createdAt: joinedAt,
        walletAddresses: {
          create: {
            walletAddress: bp.walletAddress,
            chainId: 56,
            walletProvider: 'DEMO_SIMULATION',
            verificationStatus: 'VERIFIED',
            isPrimary: true,
            verifiedAt: joinedAt,
          },
        },
        wallets: {
          createMany: {
            data: [
              { walletType: 'MAIN', currency: 'USDT', isSimulated: true },
              { walletType: 'SALARY_QUALIFICATION', currency: 'USDT', isSimulated: true },
            ],
          },
        },
      },
    });

    if (sponsorUserId) {
      await tx.referral.create({
        data: {
          userId: user.id,
          sponsorId: sponsorUserId,
          status: 'ACTIVE',
          joinedAt,
        },
      });

      const sponsorAncestors = await tx.memberClosure.findMany({
        where: { descendantId: sponsorUserId, depth: { lt: 30 } },
      });

      await tx.memberClosure.createMany({
        data: [
          { ancestorId: sponsorUserId, descendantId: user.id, depth: 1 },
          ...sponsorAncestors.map((a) => ({
            ancestorId: a.ancestorId,
            descendantId: user.id,
            depth: a.depth + 1,
          })),
        ],
        skipDuplicates: true,
      });
    }

    return user;
  }, { maxWait: 10000, timeout: 30000 });
}

async function performDemoWithdrawal(userId: string, amountUsdt: number, walletAddress: string, keySuffix: string) {
  const { config } = await getActiveRuleVersion();
  const preview = calculateWithdrawalPreview(amountUsdt, config);
  if (!preview.eligible) return false;

  return prisma.$transaction(async (tx) => {
    const idempotencyKey = `DEMO-WD-${userId}-${keySuffix}`;
    const existing = await tx.ledgerTransaction.findUnique({ where: { idempotencyKey } });
    if (existing) return false;

    const wallets = await ensureUserWallets(tx, userId);
    const mainWalletId = wallets.get('MAIN')!;
    const mainWallet = await tx.wallet.findUniqueOrThrow({ where: { id: mainWalletId } });
    if (Number(mainWallet.balance) < amountUsdt) return false;

    await postLedgerTransaction(tx, {
      eventType: 'WITHDRAWAL_REQUEST',
      description: `Demo Withdrawal $${amountUsdt} USDT (${preview.payoutPct}% payout $${preview.netPayoutUsdt} / ${preview.reinvestPct}% reinvest $${preview.reinvestUsdt})`,
      idempotencyKey,
      isSimulated: config.simulationOnly,
      postings: [{ walletId: mainWalletId, direction: 'DEBIT', amount: amountUsdt }],
    });

    if (preview.reinvestSplit && preview.reinvestUsdt > 0) {
      const systemWallets = await ensureSystemPoolWallets(tx);
      await postLedgerTransaction(tx, {
        eventType: 'WITHDRAWAL_REINVEST_40_60',
        description: `Auto-reinvest $${preview.reinvestUsdt} USDT (${config.topupSplit.salaryWalletPct}% Salary / ${config.topupSplit.systemDistributionPct}% System)`,
        idempotencyKey: `${idempotencyKey}-REINVEST`,
        isSimulated: config.simulationOnly,
        postings: [
          { walletId: wallets.get('SALARY_QUALIFICATION')!, direction: 'CREDIT', amount: preview.reinvestSplit.salaryWallet },
          { walletId: systemWallets.get('MATCHING_POOL')!, direction: 'CREDIT', amount: preview.reinvestSplit.pools.matching },
          { walletId: systemWallets.get('GLOBAL_TEAM_POOL')!, direction: 'CREDIT', amount: preview.reinvestSplit.pools.globalTeam },
          { walletId: systemWallets.get('LEVEL_INCOME_POOL')!, direction: 'CREDIT', amount: preview.reinvestSplit.pools.levelIncome },
          { walletId: systemWallets.get('VIP_POOL')!, direction: 'CREDIT', amount: preview.reinvestSplit.pools.vipPool },
          { walletId: systemWallets.get('DIAMOND_POOL')!, direction: 'CREDIT', amount: preview.reinvestSplit.pools.diamondPool },
        ],
      });
    }

    await tx.withdrawalRequest.create({
      data: {
        userId,
        destinationWallet: walletAddress,
        chainId: 56,
        amountUsdt: preview.netPayoutUsdt,
        feeUsdt: preview.commissionUsdt,
        status: 'CONFIRMED',
        idempotencyKey,
      },
    });
    return true;
  }, { maxWait: 10000, timeout: 30000 });
}

export async function seedDemo20DaysInDatabase(startDay = 1, endDay = 20) {
  if (!isDatabaseConfigured()) {
    throw new Error('DATABASE_REQUIRED_FOR_DEMO_SEED');
  }

  const activeRule = await getActiveRuleVersion();
  if (!activeRule.config.simulationOnly) {
    throw new Error('DEMO_SEED_DISABLED_IN_LIVE_MODE');
  }

  const existingDemoUsers = await prisma.user.findMany({
    where: { memberCode: { startsWith: 'VELT-DEMO' } },
    include: { walletAddresses: { take: 1 } },
  });

  const userMap = new Map<string, { id: string; walletAddress: string }>();
  for (const u of existingDemoUsers) {
    userMap.set(u.memberCode, {
      id: u.id,
      walletAddress: u.walletAddresses[0]?.walletAddress ?? u.referralCode,
    });
  }

  const now = new Date();
  const days = 20;
  const fromDay = Math.max(1, Math.min(days, startDay));
  const toDay = Math.max(fromDay, Math.min(days, endDay));

  let totalTopupsPosted = 0;
  let totalWithdrawalsPosted = 0;
  let settlementDaysExecuted = 0;

  for (let day = fromDay; day <= toDay; day++) {
    const dayDate = new Date(now.getTime() - (days - day) * 24 * 60 * 60 * 1000);
    const dateKey = getSettlementDateKey(dayDate);

    // 1. New demo users joining on this day
    const joiningToday = DEMO_USER_BLUEPRINTS.filter((b) => b.joinDay === day);
    for (const bp of joiningToday) {
      const sponsorId = bp.sponsorCode ? userMap.get(bp.sponsorCode)?.id ?? null : null;
      const user = await upsertDemoUserWithDate(bp, dayDate, sponsorId);
      userMap.set(bp.memberCode, { id: user.id, walletAddress: bp.walletAddress });

      // Activate their initial package
      const existingOrders = await prisma.packageOrder.count({ where: { userId: user.id } });
      if (existingOrders === 0) {
        await processSimulatedTopup({
          userId: user.id,
          amountUsdt: bp.initialAmountUsdt,
          txHash: `0xdemo${bp.index.toString().padStart(2, '0')}day${day.toString().padStart(2, '0')}${crypto.randomBytes(4).toString('hex')}`,
        });
        totalTopupsPosted += 1;
      }
    }

    // 2. Upgrades on scheduled day
    const upgradingToday = DEMO_USER_BLUEPRINTS.filter((b) => b.upgradeDay === day);
    for (const bp of upgradingToday) {
      const u = userMap.get(bp.memberCode);
      if (u && bp.upgradeAmountUsdt) {
        const orderCount = await prisma.packageOrder.count({ where: { userId: u.id } });
        if (orderCount < 2) {
          await processSimulatedTopup({
            userId: u.id,
            amountUsdt: bp.upgradeAmountUsdt,
          });
          totalTopupsPosted += 1;
        }
      }
    }

    // 3. Run 12:00 AM daily settlement for this simulated day
    const settlement = await runDailyMidnightSettlement(dateKey);
    if (!settlement.skipped) {
      settlementDaysExecuted += 1;
    }

    // 4. Demo withdrawals on Day 12, Day 16, Day 19
    if (day === 12 || day === 16 || day === 19) {
      for (const code of ['VELT-DEMO01', 'VELT-DEMO02', 'VELT-DEMO03']) {
        const u = userMap.get(code);
        if (!u) continue;
        const ok = await performDemoWithdrawal(u.id, 10, u.walletAddress, `D${day}`);
        if (ok) totalWithdrawalsPosted += 1;
      }
    }
  }

  const demoSummary = await getDemoAccountsSummary();

  return {
    startDay: fromDay,
    endDay: toDay,
    totalDemoUsers: demoSummary.length,
    totalTopupsPosted,
    totalWithdrawalsPosted,
    settlementDaysExecuted,
    users: demoSummary,
  };
}

export async function getDemoAccountsSummary() {
  if (!isDatabaseConfigured()) return [];

  const users = await prisma.user.findMany({
    where: { memberCode: { startsWith: 'VELT-DEMO' } },
    orderBy: { memberCode: 'asc' },
    include: {
      walletAddresses: { take: 1 },
      wallets: true,
      packageOrders: { where: { status: 'CONFIRMED' } },
      _count: { select: { sponsoredMembers: true } },
    },
  });

  return users.map((u) => {
    const main = u.wallets.find((w) => w.walletType === 'MAIN');
    const salary = u.wallets.find((w) => w.walletType === 'SALARY_QUALIFICATION');
    const totalTopup = u.packageOrders.reduce((s, o) => s + Number(o.amountUsdt), 0);
    const bp = DEMO_USER_BLUEPRINTS.find((b) => b.memberCode === u.memberCode);
    return {
      userId: u.id,
      memberCode: u.memberCode,
      walletAddress: u.walletAddresses[0]?.walletAddress ?? u.referralCode,
      label: bp?.label ?? u.memberCode,
      joinDay: bp?.joinDay ?? 1,
      mainWalletUsdt: Number(main?.balance ?? 0),
      salaryWalletUsdt: Number(salary?.balance ?? 0),
      totalTopupUsdt: totalTopup,
      directLegsCount: u._count.sponsoredMembers,
    };
  });
}

export async function loginAsDemoUser(walletAddress: string) {
  const activeRule = await getActiveRuleVersion();
  if (!activeRule.config.simulationOnly || !isDatabaseConfigured()) {
    throw new Error('DEMO_LOGIN_DISABLED');
  }

  const normalized = walletAddress.trim().toLowerCase();
  const user = await prisma.user.findFirst({
    where: {
      memberCode: { startsWith: 'VELT-DEMO' },
      OR: [{ referralCode: normalized }, { memberCode: walletAddress.trim().toUpperCase() }],
    },
    include: {
      walletAddresses: { take: 1 },
      packageOrders: { where: { status: 'CONFIRMED' }, take: 1 },
    },
  });

  if (!user) {
    throw new Error('DEMO_USER_NOT_FOUND');
  }

  const addr = user.walletAddresses[0]?.walletAddress ?? user.referralCode;
  const userType = user.packageOrders.length > 0 ? 'ACTIVE_PACKAGE_USER' : 'USER';

  return {
    token: signAuthToken({
      sub: user.id,
      role: userType,
      memberCode: user.memberCode,
      walletAddress: addr,
    }),
    userId: user.id,
    memberCode: user.memberCode,
    referralCode: user.referralCode,
    walletAddress: addr,
    chainId: 56,
    walletProvider: 'DEMO_SIMULATION',
    userType,
    verifiedAt: new Date().toISOString(),
  };
}
