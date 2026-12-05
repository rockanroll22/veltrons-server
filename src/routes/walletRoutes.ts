import { Router, type Request, type Response } from 'express';
import {
  walletChallengeSchema,
  walletVerifySchema,
  type ApiResponse,
} from '../types/common';
import { createWalletChallenge, verifyWalletSignature } from '../services/walletAuthService';

export const walletRouter = Router();

walletRouter.post('/challenge', (req: Request, res: Response<ApiResponse>) => {
  const parsed = walletChallengeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid wallet address or chain ID',
        details: parsed.error.flatten(),
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  const challenge = createWalletChallenge(parsed.data.walletAddress, parsed.data.chainId);
  res.json({
    success: true,
    data: {
      nonce: challenge.nonce,
      message: challenge.message,
      expiresAt: challenge.expiresAt.toISOString(),
    },
    meta: { timestamp: new Date().toISOString() },
  });
});

walletRouter.post('/verify-signature', (req: Request, res: Response<ApiResponse>) => {
  const parsed = walletVerifySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid verification payload',
        details: parsed.error.flatten(),
      },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }

  try {
    const session = verifyWalletSignature(parsed.data);
    res.json({
      success: true,
      data: session,
      meta: { timestamp: new Date().toISOString() },
    });
  } catch (err) {
    const code = err instanceof Error ? err.message : 'VERIFICATION_FAILED';
    res.status(401).json({
      success: false,
      error: {
        code,
        message: 'Wallet signature verification failed',
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
});
