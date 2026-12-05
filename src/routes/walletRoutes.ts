import { Router, type Request, type Response } from 'express';
import { createWalletChallenge, verifyWalletSignature } from '../services/walletAuthService';
import {
  walletChallengeSchema,
  walletVerifySchema,
  type ApiResponse,
} from '../types/common';

export const walletRouter = Router();

walletRouter.post('/challenge', async (req: Request, res: Response<ApiResponse>) => {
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

  try {
    const challenge = await createWalletChallenge(
      parsed.data.walletAddress,
      parsed.data.chainId
    );
    res.json({
      success: true,
      data: {
        nonce: challenge.nonce,
        message: challenge.message,
        expiresAt: challenge.expiresAt.toISOString(),
      },
      meta: { timestamp: new Date().toISOString() },
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: {
        code: 'CHALLENGE_CREATE_FAILED',
        message: err instanceof Error ? err.message : 'Failed to create challenge',
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
});

walletRouter.post('/verify-signature', async (req: Request, res: Response<ApiResponse>) => {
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
    const session = await verifyWalletSignature(parsed.data);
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
