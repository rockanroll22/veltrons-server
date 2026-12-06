import type { Prisma } from '@prisma/client';

/**
 * Acquires a PostgreSQL transaction-scoped advisory lock for a given lock key.
 * Automatically released when the surrounding prisma.$transaction commits or rolls back.
 */
export async function tryAcquireTransactionAdvisoryLock(
  tx: Prisma.TransactionClient,
  lockKey: string
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ locked: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) AS locked
  `;
  return Boolean(rows[0]?.locked);
}

/**
 * Blocks until a transaction-scoped advisory lock for the given userId is acquired.
 * Prevents concurrent race conditions on withdrawals and top-ups for the same user.
 */
export async function acquireUserTransactionLock(
  tx: Prisma.TransactionClient,
  userId: string
): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext(${`user_tx:${userId}`}))
  `;
}
