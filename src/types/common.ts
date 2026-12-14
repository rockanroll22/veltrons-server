import { z } from 'zod';

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  meta?: {
    timestamp: string;
    requestId?: string;
  };
}

export const evmAddressSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, 'Invalid EVM wallet address');

export const walletChallengeSchema = z.object({
  walletAddress: evmAddressSchema,
  chainId: z.number().int().positive(),
});

export const walletVerifySchema = z.object({
  walletAddress: evmAddressSchema,
  chainId: z.number().int().positive(),
  nonce: z.string().min(8),
  signature: z.string().min(10),
  walletProvider: z.enum(['TOKENPOCKET', 'WALLETCONNECT', 'METAMASK']).default('TOKENPOCKET'),
  referralCode: z.string().max(64).optional(),
});

export const SUPPORTED_NETWORKS = {
  BSC_MAINNET: {
    chainId: 56,
    name: 'BNB Smart Chain',
    currencySymbol: 'BNB',
    paymentToken: 'USDT (BEP-20)',
  },
  BSC_TESTNET: {
    chainId: 97,
    name: 'BNB Smart Chain Testnet',
    currencySymbol: 'tBNB',
    paymentToken: 'USDT (Testnet)',
  },
} as const;

export const INITIAL_BODH_RULE_CONFIG = {
  simulationOnly: false,
  mlmStructure: 'MULTI_LEG_UNILEVEL',
  registrationMinUsdt: 10,
  minTopupUsdt: 5,
  minWithdrawalUsdt: 5,
  topupSplit: {
    salaryQualificationPct: 40,
    systemDistributionPct: 60,
  },
  systemPoolSplit: {
    matchingPct: 30,
    globalTeamPct: 37.5,
    levelIncomePct: 15,
    vipPoolPct: 10,
    diamondPoolPct: 7.5,
  },
} as const;
