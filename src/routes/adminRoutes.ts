import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import { requireUserType, type AuthenticatedRequest } from '../middleware/rbacMiddleware';
import { emitAdminUpdate, emitUserUpdate } from '../lib/realtime';
import { ensureUserWallets, postLedgerTransaction } from '../services/ledgerService';
import { getActiveRuleVersion } from '../services/ruleConfigService';
import { escapeHtml, sendAdminAlert } from '../services/telegramService';
import type { ApiResponse } from '../types/common';

export const adminRouter = Router();

adminRouter.use(requireUserType(['ADMIN', 'SUPER_ADMIN']));

const decisionSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  txHash: z.string().optional(),
});

adminRouter.get('/overview', async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const activeRule = await getActiveRuleVersion();

  if (!isDatabaseConfigured()) {
    res.json({
      success: true,
      data: {
        viewerRole: req.userType,
        activeRuleVersion: activeRule.version,
        simulationOnly: activeRule.config.simulationOnly,
        summary: {
          totalUsers: 0,
          activePackageUsers: 0,
          totalTopupVolumeUsdt: 0,
          pendingWithdrawals: 0,
        },
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  const [totalUsers, ordersAgg, pendingWithdrawals] = await Promise.all([
    prisma.user.count(),
    prisma.packageOrder.aggregate({
      where: { status: 'CONFIRMED' },
      _sum: { amountUsdt: true },
    }),
    prisma.withdrawalRequest.count({ where: { status: 'REQUESTED' } }),
  ]);

  res.json({
    success: true,
    data: {
      viewerRole: req.userType,
      activeRuleVersion: activeRule.version,
      simulationOnly: activeRule.config.simulationOnly,
      summary: {
        totalUsers,
        activePackageUsers: totalUsers,
        totalTopupVolumeUsdt: Number(ordersAgg._sum.amountUsdt ?? 0),
        pendingWithdrawals,
      },
    },
    meta: { timestamp: new Date().toISOString() },
  });
});

adminRouter.get('/withdrawals', async (_req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  if (!isDatabaseConfigured()) {
    res.json({
      success: true,
      data: { requests: [] },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  const requests = await prisma.withdrawalRequest.findMany({
    include: { user: true },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  res.json({
    success: true,
    data: {
      requests: requests.map((r) => ({
        id: r.id,
        memberCode: r.user.memberCode,
        destinationWallet: r.destinationWallet,
        amountUsdt: Number(r.amountUsdt),
        feeUsdt: Number(r.feeUsdt),
        status: r.status,
        txHash: r.txHash,
        createdAt: r.createdAt.toISOString(),
      })),
    },
    meta: { timestamp: new Date().toISOString() },
  });
});

adminRouter.post(
  '/withdrawals/:id/decision',
  async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    const parsed = decisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid decision payload' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    if (!isDatabaseConfigured()) {
      res.status(400).json({
        success: false,
        error: { code: 'DB_REQUIRED', message: 'Database required' },
        meta: { timestamp: new Date().toISOString() },
      });
      return;
    }

    const withdrawalId = String(req.params.id);
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.withdrawalRequest.findUniqueOrThrow({
        where: { id: withdrawalId },
      });
      if (existing.status !== 'REQUESTED') {
        throw new Error('WITHDRAWAL_ALREADY_PROCESSED');
      }

      if (parsed.data.decision === 'REJECTED') {
        const wallets = await ensureUserWallets(tx, existing.userId);
        await postLedgerTransaction(tx, {
          eventType: 'WITHDRAWAL_REVERSAL',
          description: `Refund rejected withdrawal ${existing.id}`,
          idempotencyKey: `WD-REFUND-${existing.id}-${crypto.randomBytes(2).toString('hex')}`,
          postings: [
            {
              walletId: wallets.get('MAIN')!,
              direction: 'CREDIT',
              amount: Number(existing.amountUsdt),
            },
          ],
        });
      }

      await tx.auditLog.create({
        data: {
          action: `WITHDRAWAL_${parsed.data.decision}`,
          entityType: 'WithdrawalRequest',
          entityId: existing.id,
          details: { actorEmail: req.actorEmail, decision: parsed.data.decision },
        },
      });

      return tx.withdrawalRequest.update({
        where: { id: existing.id },
        data: {
          status: parsed.data.decision,
          txHash: parsed.data.txHash,
          reviewedAt: new Date(),
        },
      });
    });

    emitUserUpdate(updated.userId, 'withdrawal:updated', {
      id: updated.id,
      status: updated.status,
    });
    emitAdminUpdate('dashboard:refresh', {
      reason: 'WITHDRAWAL_DECISION',
      withdrawalId: updated.id,
      status: updated.status,
    });

    sendAdminAlert(
      [
        `<b>Admin Withdrawal ${escapeHtml(updated.status)}</b>`,
        `• Request ID: <code>${escapeHtml(updated.id)}</code>`,
        `• Amount: <b>$${Number(updated.amountUsdt).toFixed(2)} USDT</b>`,
        `• Decision By: ${escapeHtml(req.actorEmail ?? 'Admin')}`,
        parsed.data.txHash ? `• TxHash: <code>${escapeHtml(parsed.data.txHash.slice(0, 14))}...${escapeHtml(parsed.data.txHash.slice(-6))}</code>` : '',
      ]
        .filter(Boolean)
        .join('\n')
    );

    res.json({
      success: true,
      data: { id: updated.id, status: updated.status },
      meta: { timestamp: new Date().toISOString() },
    });
  }
);
