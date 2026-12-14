import crypto from 'node:crypto';
import type { LedgerEntryDirection, Prisma, WalletType } from '@prisma/client';
import { isDatabaseConfigured, prisma } from '../lib/prisma';

const SYSTEM_POOL_TYPES: WalletType[] = [
  'SYSTEM_DISTRIBUTION',
  'MATCHING_POOL',
  'GLOBAL_TEAM_POOL',
  'LEVEL_INCOME_POOL',
  'VIP_POOL',
  'DIAMOND_POOL',
];

export async function ensureSystemPoolWallets(tx: Prisma.TransactionClient) {
  const existing = await tx.wallet.findMany({
    where: { userId: null, walletType: { in: SYSTEM_POOL_TYPES }, currency: 'USDT' },
    orderBy: [{ balance: 'desc' }, { createdAt: 'asc' }],
  });
  const map = new Map<WalletType, string>();
  for (const w of existing) {
    if (!map.has(w.walletType)) {
      map.set(w.walletType, w.id);
    }
  }

  for (const walletType of SYSTEM_POOL_TYPES) {
    if (!map.has(walletType)) {
      const created = await tx.wallet.create({
        data: { userId: null, walletType, currency: 'USDT', isSimulated: false },
      });
      map.set(walletType, created.id);
    }
  }

  return map;
}

export async function ensureUserWallets(tx: Prisma.TransactionClient, userId: string) {
  const types: WalletType[] = ['MAIN', 'SALARY_QUALIFICATION'];
  const existing = await tx.wallet.findMany({
    where: { userId, walletType: { in: types }, currency: 'USDT' },
    orderBy: [{ balance: 'desc' }, { totalCredited: 'desc' }, { createdAt: 'asc' }],
  });
  const map = new Map<WalletType, string>();
  for (const w of existing) {
    if (!map.has(w.walletType)) {
      map.set(w.walletType, w.id);
    }
  }

  for (const walletType of types) {
    if (!map.has(walletType)) {
      const created = await tx.wallet.create({
        data: { userId, walletType, currency: 'USDT', isSimulated: false },
      });
      map.set(walletType, created.id);
    }
  }

  return map;
}

export interface LedgerPostingInput {
  walletId: string;
  direction: LedgerEntryDirection;
  amount: number;
}

export async function postLedgerTransaction(
  tx: Prisma.TransactionClient,
  params: {
    eventType: string;
    description: string;
    idempotencyKey: string;
    ruleVersionId?: string;
    isSimulated?: boolean;
    postings: LedgerPostingInput[];
    metadata?: Record<string, unknown>;
  }
) {
  const existing = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: params.idempotencyKey },
  });
  if (existing) return existing;

  const validPostings = params.postings.filter((p) => p.amount > 0);
  if (validPostings.length === 0) return null;

  const ledgerTx = await tx.ledgerTransaction.create({
    data: {
      reference: `TXN-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      idempotencyKey: params.idempotencyKey,
      eventType: params.eventType,
      description: params.description,
      status: 'POSTED',
      isSimulated: params.isSimulated ?? true,
      ruleVersionId: params.ruleVersionId,
      metadata: (params.metadata ?? {}) as Prisma.InputJsonValue,
    },
  });

  for (const posting of validPostings) {
    const wallet = await tx.wallet.findUniqueOrThrow({ where: { id: posting.walletId } });
    const currentBalance = Number(wallet.balance);
    const delta = posting.direction === 'CREDIT' ? posting.amount : -posting.amount;
    const nextBalance = Math.max(0, Math.round((currentBalance + delta) * 1e8) / 1e8);

    await tx.wallet.update({
      where: { id: wallet.id },
      data: {
        balance: nextBalance,
        totalCredited:
          posting.direction === 'CREDIT'
            ? Number(wallet.totalCredited) + posting.amount
            : undefined,
        totalDebited:
          posting.direction === 'DEBIT'
            ? Number(wallet.totalDebited) + posting.amount
            : undefined,
      },
    });

    await tx.ledgerEntry.create({
      data: {
        ledgerTransactionId: ledgerTx.id,
        walletId: wallet.id,
        direction: posting.direction,
        amount: posting.amount,
        balanceAfter: nextBalance,
      },
    });
  }

  return ledgerTx;
}

/**
 * Merges any duplicate (userId, walletType) or (null, walletType) wallets created
 * when switching between Simulation and Live Mode.
 */
export async function mergeDuplicateWallets() {
  if (!isDatabaseConfigured()) return { mergedGroups: 0 };
  return prisma.$transaction(async (tx) => {
    const allWallets = await tx.wallet.findMany({
      orderBy: [{ balance: 'desc' }, { totalCredited: 'desc' }, { createdAt: 'asc' }],
    });
    const grouped = new Map<string, typeof allWallets>();
    for (const w of allWallets) {
      const key = `${w.userId ?? 'SYSTEM'}:${w.walletType}:${w.currency}`;
      const list = grouped.get(key) ?? [];
      list.push(w);
      grouped.set(key, list);
    }

    let mergedGroups = 0;
    for (const group of grouped.values()) {
      if (group.length <= 1) continue;
      const [primary, ...duplicates] = group;
      let extraBalance = 0;
      let extraCredited = 0;
      let extraDebited = 0;

      for (const dup of duplicates) {
        extraBalance += Number(dup.balance);
        extraCredited += Number(dup.totalCredited);
        extraDebited += Number(dup.totalDebited);
        await tx.ledgerEntry.updateMany({
          where: { walletId: dup.id },
          data: { walletId: primary.id },
        });
        await tx.wallet.delete({ where: { id: dup.id } });
      }

      if (extraBalance !== 0 || extraCredited !== 0 || extraDebited !== 0) {
        await tx.wallet.update({
          where: { id: primary.id },
          data: {
            balance: Number(primary.balance) + extraBalance,
            totalCredited: Number(primary.totalCredited) + extraCredited,
            totalDebited: Number(primary.totalDebited) + extraDebited,
          },
        });
      }
      mergedGroups += 1;
    }

    return { mergedGroups };
  });
}
