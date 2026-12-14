import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { Contract, JsonRpcProvider, Wallet, formatEther, formatUnits, parseUnits } from 'ethers';
import { z } from 'zod';
import { isDatabaseConfigured, prisma } from '../lib/prisma';

const BSC_USDT_DEFAULT = '0x55d398326f99059fF775485246999027B3197955';
const ERC20_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
];

const evmAddressSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, 'Must be a valid 0x EVM address');

export const splitWalletSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(60),
  address: evmAddressSchema,
  sharePct: z.number().min(0).max(100),
  isActive: z.boolean(),
});

export const treasuryConfigSchema = z
  .object({
    depositMode: z.enum(['DIRECT_TRANSFER', 'MULTI_WALLET_SPLIT']),
    directCompanyWallet: evmAddressSchema,
    routerContractAddress: z
      .string()
      .trim()
      .refine((v) => v === '' || /^0x[a-fA-F0-9]{40}$/.test(v), 'Invalid router contract address'),
    usdtContractAddress: evmAddressSchema,
    splitWallets: z.array(splitWalletSchema).min(1).max(5),
    withdrawalMode: z.enum(['AUTO', 'HOLD_ALL', 'PAUSED']),
    maxAutoSingleWithdrawalUsdt: z.number().positive(),
    maxAutoDailyWithdrawalUsdt: z.number().positive(),
    blockedWithdrawalUserIds: z.array(z.string()).default([]),
  })
  .superRefine((data, ctx) => {
    const active = data.splitWallets.filter((w) => w.isActive);
    if (active.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one split wallet must be active',
        path: ['splitWallets'],
      });
      return;
    }
    const sum = active.reduce((s, w) => s + w.sharePct, 0);
    if (Math.abs(sum - 100) > 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Active split wallet percentages must sum to 100% (currently ${sum}%)`,
        path: ['splitWallets'],
      });
    }
  });

export type TreasuryConfig = z.infer<typeof treasuryConfigSchema>;

const DEFAULT_TREASURY_CONFIG: TreasuryConfig = {
  depositMode: 'DIRECT_TRANSFER',
  directCompanyWallet:
    process.env.BODH_TREASURY_ADDRESS && /^0x[a-fA-F0-9]{40}$/.test(process.env.BODH_TREASURY_ADDRESS)
      ? process.env.BODH_TREASURY_ADDRESS
      : '0x1111111111111111111111111111111111111111',
  routerContractAddress: process.env.BODH_PAYMENT_CONTRACT_ADDRESS || '',
  usdtContractAddress:
    process.env.USDT_BEP20_CONTRACT_ADDRESS &&
    /^0x[a-fA-F0-9]{40}$/.test(process.env.USDT_BEP20_CONTRACT_ADDRESS)
      ? process.env.USDT_BEP20_CONTRACT_ADDRESS
      : BSC_USDT_DEFAULT,
  splitWallets: [
    {
      id: 'cold-company',
      label: 'Company Cold Wallet',
      address: '0x1111111111111111111111111111111111111111',
      sharePct: 85,
      isActive: true,
    },
    {
      id: 'cold-developer',
      label: 'Developer Wallet',
      address: '0x2222222222222222222222222222222222222222',
      sharePct: 10,
      isActive: true,
    },
    {
      id: 'hot-payout-reserve',
      label: 'Hot Payout Reserve',
      address: '0x3333333333333333333333333333333333333333',
      sharePct: 5,
      isActive: true,
    },
  ],
  withdrawalMode: 'AUTO',
  maxAutoSingleWithdrawalUsdt: 500,
  maxAutoDailyWithdrawalUsdt: 5000,
  blockedWithdrawalUserIds: [],
};

let inMemoryTreasury: TreasuryConfig = structuredClone(DEFAULT_TREASURY_CONFIG);

export async function getTreasuryConfig(): Promise<TreasuryConfig> {
  if (!isDatabaseConfigured()) {
    return inMemoryTreasury;
  }

  const row = await prisma.systemSetting.findUnique({
    where: { key: 'treasury_config' },
  });

  if (!row) {
    await prisma.systemSetting.create({
      data: {
        key: 'treasury_config',
        value: DEFAULT_TREASURY_CONFIG as unknown as Prisma.InputJsonValue,
        description: 'Direct/Multi-Cold Wallet deposit & Auto-Withdrawal treasury settings',
      },
    });
    return DEFAULT_TREASURY_CONFIG;
  }

  const parsed = treasuryConfigSchema.safeParse({
    ...DEFAULT_TREASURY_CONFIG,
    ...(typeof row.value === 'object' && row.value ? row.value : {}),
  });
  return parsed.success ? parsed.data : DEFAULT_TREASURY_CONFIG;
}

export async function updateTreasuryConfig(
  input: unknown,
  actorId?: string
): Promise<TreasuryConfig> {
  const validated = treasuryConfigSchema.parse(input);

  if (!isDatabaseConfigured()) {
    inMemoryTreasury = validated;
    return validated;
  }

  await prisma.systemSetting.upsert({
    where: { key: 'treasury_config' },
    update: {
      value: validated as unknown as Prisma.InputJsonValue,
      description: 'Direct/Multi-Cold Wallet deposit & Auto-Withdrawal treasury settings',
    },
    create: {
      key: 'treasury_config',
      value: validated as unknown as Prisma.InputJsonValue,
      description: 'Direct/Multi-Cold Wallet deposit & Auto-Withdrawal treasury settings',
    },
  });

  const validActor =
    actorId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actorId)
      ? actorId
      : null;

  await prisma.auditLog.create({
    data: {
      actorId: validActor,
      action: 'TREASURY_CONFIG_UPDATED',
      entityType: 'SystemSetting',
      entityId: 'treasury_config',
      details: validated as unknown as Prisma.InputJsonValue,
    },
  });

  return validated;
}

export async function toggleUserWithdrawalBlock(
  userId: string,
  blocked: boolean,
  actorId?: string
): Promise<TreasuryConfig> {
  const current = await getTreasuryConfig();
  const set = new Set(current.blockedWithdrawalUserIds);
  if (blocked) {
    set.add(userId);
  } else {
    set.delete(userId);
  }
  return updateTreasuryConfig(
    { ...current, blockedWithdrawalUserIds: Array.from(set) },
    actorId
  );
}

function resolveHotWallet(secret: string, provider?: JsonRpcProvider) {
  const cleaned = secret.trim().replace(/^["']|["']$/g, '').trim();
  if (!cleaned) return null;
  if (/\s+/.test(cleaned)) {
    const phrase = cleaned.replace(/\s+/g, ' ');
    return Wallet.fromPhrase(phrase, provider);
  }
  return new Wallet(cleaned, provider);
}

export async function getHotWalletStatus(usdtContractAddress?: string) {
  const pk = (process.env.HOT_WALLET_PRIVATE_KEY ?? '').trim();
  const liveWithdrawalsEnabled = process.env.ENABLE_LIVE_WITHDRAWALS === 'true';

  if (!pk) {
    return {
      configured: false,
      liveWithdrawalsEnabled,
      address: null as string | null,
      bnbBalance: null as string | null,
      usdtBalance: null as string | null,
    };
  }

  try {
    const rpcUrl = process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org/';
    const provider = new JsonRpcProvider(rpcUrl);
    const signer = resolveHotWallet(pk, provider);
    if (!signer) {
      return {
        configured: false,
        liveWithdrawalsEnabled,
        address: null as string | null,
        bnbBalance: null as string | null,
        usdtBalance: null as string | null,
      };
    }
    const usdtAddr = usdtContractAddress || BSC_USDT_DEFAULT;
    const usdt = new Contract(usdtAddr, ERC20_ABI, provider);

    const [bnbRaw, usdtRaw] = await Promise.race([
      Promise.all([provider.getBalance(signer.address), usdt.balanceOf(signer.address)]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('RPC_TIMEOUT')), 3500)),
    ]);

    return {
      configured: true,
      liveWithdrawalsEnabled,
      address: signer.address,
      bnbBalance: Number.parseFloat(formatEther(bnbRaw as bigint)).toFixed(4),
      usdtBalance: Number.parseFloat(formatUnits(usdtRaw as bigint, 18)).toFixed(2),
    };
  } catch {
    try {
      const signer = resolveHotWallet(pk);
      return {
        configured: Boolean(signer),
        liveWithdrawalsEnabled,
        address: signer?.address ?? null,
        bnbBalance: null,
        usdtBalance: null,
      };
    } catch {
      return {
        configured: false,
        liveWithdrawalsEnabled,
        address: null,
        bnbBalance: null,
        usdtBalance: null,
      };
    }
  }
}

export async function executeHotWalletPayout(params: {
  destinationWallet: string;
  amountUsdt: number;
  usdtContractAddress: string;
  simulationOnly?: boolean;
}): Promise<{ broadcasted: boolean; txHash: string; status: 'CONFIRMED' | 'BROADCASTED' }> {
  const pk = (process.env.HOT_WALLET_PRIVATE_KEY ?? '').trim();
  const liveEnabled = process.env.ENABLE_LIVE_WITHDRAWALS === 'true';

  if (params.simulationOnly || !liveEnabled || !pk) {
    return {
      broadcasted: false,
      txHash: `0xsim_${crypto.randomBytes(16).toString('hex')}`,
      status: 'CONFIRMED',
    };
  }

  const rpcUrl = process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org/';
  const provider = new JsonRpcProvider(rpcUrl);
  const signer = resolveHotWallet(pk, provider);
  if (!signer) {
    throw new Error('Hot wallet credential is invalid or empty');
  }
  const usdt = new Contract(params.usdtContractAddress || BSC_USDT_DEFAULT, ERC20_ABI, signer);
  const weiAmount = parseUnits(params.amountUsdt.toFixed(6), 18);

  const tx = await usdt.transfer(params.destinationWallet, weiAmount);
  return {
    broadcasted: true,
    txHash: tx.hash as string,
    status: 'BROADCASTED',
  };
}
