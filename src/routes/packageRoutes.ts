import { Router, type Request, type Response } from 'express';
import { INITIAL_BODH_RULE_CONFIG, type ApiResponse } from '../types/common';

export const packageRouter = Router();

const CATALOG_PACKAGES = [
  {
    id: 'pkg-activation-10',
    code: 'ACTIVATION_10',
    name: 'Starter Activation',
    priceUsdt: '10.00',
    description: 'Minimum registration & account activation package on BNB Smart Chain.',
    badge: 'Entry',
    features: [
      'Account & Multi-Leg Referral Activation',
      '40% Salary Qualification ($4.00)',
      '60% System & Distribution ($6.00)',
      'BEP-20 USDT Payment Ready',
    ],
    isActive: true,
  },
  {
    id: 'pkg-standard-100',
    code: 'STANDARD_100',
    name: 'Veltrons Core 100',
    priceUsdt: '100.00',
    description: 'Standard top-up package aligned with the $100 Veltrons distribution model.',
    badge: 'Most Popular',
    features: [
      '$40.00 → Salary Qualification Wallet (40%)',
      '$60.00 → System & Distribution Pool (60%)',
      'Eligible for 30-Level Global & 9-Level Pools',
      'Simulation Ledger & Real-Time Tracking',
    ],
    isActive: true,
  },
  {
    id: 'pkg-growth-500',
    code: 'GROWTH_500',
    name: 'Veltrons Growth 500',
    priceUsdt: '500.00',
    description: 'Accelerated qualification tier for active multi-leg team builders.',
    badge: 'Builder',
    features: [
      '$200.00 → Salary Qualification Wallet (40%)',
      '$300.00 → System & Distribution Pool (60%)',
      '120-Day Salary Cycle Tracking',
      'Priority Multi-Leg Analytics',
    ],
    isActive: true,
  },
  {
    id: 'pkg-executive-1000',
    code: 'EXECUTIVE_1000',
    name: 'Veltrons Executive 1000',
    priceUsdt: '1000.00',
    description: 'High-volume qualification package for VIP & Diamond Club progression.',
    badge: 'Executive',
    features: [
      '$400.00 → Salary Qualification Wallet (40%)',
      '$600.00 → System & Distribution Pool (60%)',
      'VIP-1 to VIP-5 Qualification Progress',
      'Diamond Club Pool Eligibility Tracking',
    ],
    isActive: true,
  },
];

packageRouter.get('/', (_req: Request, res: Response<ApiResponse>) => {
  res.json({
    success: true,
    data: {
      simulationOnly: INITIAL_BODH_RULE_CONFIG.simulationOnly,
      paymentToken: 'USDT (BEP-20)',
      chainId: 56,
      packages: CATALOG_PACKAGES,
    },
    meta: { timestamp: new Date().toISOString() },
  });
});
