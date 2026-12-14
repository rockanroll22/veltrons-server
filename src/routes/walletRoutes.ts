import { Router, type Request, type Response } from 'express';
import { getDemoAccountsSummary, loginAsDemoUser } from '../services/demoSeedService';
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
    const messageMap: Record<string, string> = {
      INVALID_CHALLENGE: 'Wallet authentication challenge not found. Please try again.',
      CHALLENGE_ALREADY_USED: 'Wallet challenge already used. Please try again.',
      CHALLENGE_EXPIRED: 'Wallet challenge expired. Please try again.',
      CHALLENGE_MISMATCH: 'Wallet address or network mismatch during verification.',
      INVALID_SIGNATURE: 'Invalid wallet signature format.',
      SIGNATURE_ADDRESS_MISMATCH: 'Signed message does not match connected wallet address.',
      SPONSOR_REQUIRED: 'A valid referral link (?ref=...) is required to register.',
      SPONSOR_NOT_FOUND: 'Referral sponsor wallet or code was not found.',
    };
    res.status(401).json({
      success: false,
      error: {
        code,
        message: messageMap[code] ?? 'Wallet signature verification failed',
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
});

walletRouter.get('/demo-accounts', async (_req: Request, res: Response<ApiResponse>) => {
  try {
    const accounts = await getDemoAccountsSummary();
    res.json({
      success: true,
      data: { accounts },
      meta: { timestamp: new Date().toISOString() },
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: {
        code: 'DEMO_ACCOUNTS_FAILED',
        message: err instanceof Error ? err.message : 'Could not load demo accounts',
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
});

walletRouter.post('/demo-login', async (req: Request, res: Response<ApiResponse>) => {
  const walletOrCode = typeof req.body?.walletAddress === 'string' ? req.body.walletAddress : '';
  if (!walletOrCode.trim()) {
    res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'walletAddress or memberCode is required' },
      meta: { timestamp: new Date().toISOString() },
    });
    return;
  }
  try {
    const session = await loginAsDemoUser(walletOrCode);
    res.json({
      success: true,
      data: session,
      meta: { timestamp: new Date().toISOString() },
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: {
        code: err instanceof Error ? err.message : 'DEMO_LOGIN_FAILED',
        message: 'Demo login failed',
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }
});
