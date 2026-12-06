import crypto from 'node:crypto';
import type { LedgerEntryDirection, Prisma, WalletType } from '@prisma/client';

const SYSTEM_POOL_TYPES: WalletType[] = [
  'SYSTEM_DISTRIBUTION',
  'MATCHING_POOL',
  'GLOBAL_TEAM_POOL',
  'LEVEL_INCOME_POOL',
  'VIP_POOL',
  'DIAMOND_POOL',
];

export async function ensureSystemPoolWallets(tx: Prisma.TransactionClient) {
  const map = new Map<WalletType, string>();

  for (const walletType of SYSTEM_POOL_TYPES) {
    let wallet = await tx.wallet.findFirst({
      where: { userId: null, walletType, currency: 'USDT', isSimulated: true },
    });
    if (!wallet) {
      wallet = await tx.wallet.create({
        data: {
          userId: null,
          walletType,
          currency: 'USDT',
          isSimulated: true,
        },
      });
    }
    map.set(walletType, wallet.id);
  }

  return map;
}

export async function ensureUserWallets(tx: Prisma.TransactionClient, userId: string) {
  const types: WalletType[] = ['MAIN', 'SALARY_QUALIFICATION'];
  const map = new Map<WalletType, string>();

  for (const walletType of types) {
    let wallet = await tx.wallet.findFirst({
      where: { userId, walletType, currency: 'USDT', isSimulated: true },
    });
    if (!wallet) {
      wallet = await tx.wallet.create({
        data: {
          userId,
          walletType,
          currency: 'USDT',
          isSimulated: true,
        },
      });
    }
    map.set(walletType, wallet.id);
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
