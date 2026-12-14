import crypto from 'node:crypto';
import { verifyMessage } from 'ethers';
import { isDatabaseConfigured, prisma } from '../lib/prisma';
import { signAuthToken } from './jwtService';

export interface WalletChallengeRecord {
  walletAddress: string;
  chainId: number;
  nonce: string;
  message: string;
  expiresAt: Date;
  consumedAt: Date | null;
}

export interface VerifiedWalletSession {
  token: string;
  userId: string;
  memberCode: string;
  referralCode: string;
  walletAddress: string;
  chainId: number;
  walletProvider: string;
  userType: 'USER' | 'ACTIVE_PACKAGE_USER';
  verifiedAt: string;
}

const challengeStore = new Map<string, WalletChallengeRecord>();
const memberStore = new Map<string, VerifiedWalletSession>();

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export async function createWalletChallenge(
  walletAddress: string,
  chainId: number
): Promise<WalletChallengeRecord> {
  const normalizedAddress = walletAddress.toLowerCase();
  const nonce = crypto.randomBytes(16).toString('hex');
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + CHALLENGE_TTL_MS);

  const message = [
    'Veltrons Platform Authentication',
    `Wallet: ${normalizedAddress}`,
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt.toISOString()}`,
    `Expires At: ${expiresAt.toISOString()}`,
    'Sign this message to prove wallet ownership. No gas fee or token transfer is triggered.',
  ].join('\n');

  const record: WalletChallengeRecord = {
    walletAddress: normalizedAddress,
    chainId,
    nonce,
    message,
    expiresAt,
    consumedAt: null,
  };

  if (isDatabaseConfigured()) {
    await prisma.walletChallenge.create({
      data: {
        walletAddress: normalizedAddress,
        chainId,
        nonce,
        message,
        expiresAt,
      },
    });
  } else {
    challengeStore.set(nonce, record);
  }

  return record;
}

export async function verifyWalletSignature(params: {
  walletAddress: string;
  chainId: number;
  nonce: string;
  signature: string;
  walletProvider: string;
  referralCode?: string;
}): Promise<VerifiedWalletSession> {
  const normalizedAddress = params.walletAddress.toLowerCase();

  const challenge = isDatabaseConfigured()
    ? await prisma.walletChallenge.findUnique({ where: { nonce: params.nonce } })
    : challengeStore.get(params.nonce);

  if (!challenge) {
    throw new Error('INVALID_CHALLENGE');
  }
  if (challenge.consumedAt) {
    throw new Error('CHALLENGE_ALREADY_USED');
  }
  if (challenge.expiresAt.getTime() < Date.now()) {
    throw new Error('CHALLENGE_EXPIRED');
  }
  if (challenge.walletAddress !== normalizedAddress || challenge.chainId !== params.chainId) {
    throw new Error('CHALLENGE_MISMATCH');
  }

  let recoveredAddress: string;
  try {
    recoveredAddress = verifyMessage(challenge.message, params.signature).toLowerCase();
  } catch {
    throw new Error('INVALID_SIGNATURE');
  }

  if (recoveredAddress !== normalizedAddress) {
    throw new Error('SIGNATURE_ADDRESS_MISMATCH');
  }

  const now = new Date();

  if (isDatabaseConfigured()) {
    const result = await prisma.$transaction(async (tx) => {
      await tx.walletChallenge.update({
        where: { nonce: params.nonce },
        data: { consumedAt: now },
      });

      const existingWallet = await tx.walletAddress.findUnique({
        where: {
          walletAddress_chainId: {
            walletAddress: normalizedAddress,
            chainId: params.chainId,
          },
        },
        include: { user: true },
      });

      if (existingWallet) {
        await tx.walletAddress.update({
          where: { id: existingWallet.id },
          data: {
            walletProvider: params.walletProvider,
            verificationStatus: 'VERIFIED',
            verifiedAt: now,
          },
        });
        return existingWallet.user;
      }

      const existingWalletAnyChain = await tx.walletAddress.findFirst({
        where: { walletAddress: normalizedAddress },
        include: { user: true },
      });

      const existingUserByWallet =
        existingWalletAnyChain?.user ??
        (await tx.user.findFirst({
          where: {
            OR: [
              { referralCode: normalizedAddress },
              { email: `${normalizedAddress}@wallet.veltrons.io` },
            ],
          },
        }));

      if (existingUserByWallet) {
        await tx.walletAddress.upsert({
          where: {
            walletAddress_chainId: {
              walletAddress: normalizedAddress,
              chainId: params.chainId,
            },
          },
          update: {
            walletProvider: params.walletProvider,
            verificationStatus: 'VERIFIED',
            verifiedAt: now,
          },
          create: {
            userId: existingUserByWallet.id,
            walletAddress: normalizedAddress,
            chainId: params.chainId,
            walletProvider: params.walletProvider,
            verificationStatus: 'VERIFIED',
            isPrimary: false,
            verifiedAt: now,
          },
        });
        return existingUserByWallet;
      }

      const shortHex = normalizedAddress.slice(2, 8).toUpperCase();
      let memberCode = `VELT-${shortHex}`;
      const existingCode = await tx.user.findUnique({ where: { memberCode } });
      if (existingCode) {
        memberCode = `VELT-${normalizedAddress.slice(2, 10).toUpperCase()}`;
      }
      const newUser = await tx.user.create({
        data: {
          memberCode,
          referralCode: normalizedAddress,
          email: `${normalizedAddress}@wallet.veltrons.io`,
          passwordHash: 'WALLET_ONLY_AUTH',
          status: 'ACTIVE',
          walletAddresses: {
            create: {
              walletAddress: normalizedAddress,
              chainId: params.chainId,
              walletProvider: params.walletProvider,
              verificationStatus: 'VERIFIED',
              isPrimary: true,
              verifiedAt: now,
            },
          },
          wallets: {
            createMany: {
              data: [
                { walletType: 'MAIN', currency: 'USDT', isSimulated: true },
                { walletType: 'SALARY_QUALIFICATION', currency: 'USDT', isSimulated: true },
              ],
            },
          },
        },
      });

      // Multi-Leg Sponsor Referral + Closure Table (up to 30 levels, cycle-safe)
      const rawRef = params.referralCode?.trim().toLowerCase();
      if (rawRef && rawRef !== normalizedAddress && rawRef !== memberCode.toLowerCase()) {
        const sponsor = await tx.user.findFirst({
          where: {
            OR: [
              { referralCode: rawRef },
              { memberCode: rawRef.toUpperCase() },
            ],
          },
        });

        if (sponsor && sponsor.id !== newUser.id) {
          await tx.referral.create({
            data: {
              userId: newUser.id,
              sponsorId: sponsor.id,
              status: 'ACTIVE',
            },
          });

          const sponsorAncestors = await tx.memberClosure.findMany({
            where: { descendantId: sponsor.id, depth: { lt: 30 } },
          });

          const closureRows = [
            { ancestorId: sponsor.id, descendantId: newUser.id, depth: 1 },
            ...sponsorAncestors.map((a) => ({
              ancestorId: a.ancestorId,
              descendantId: newUser.id,
              depth: a.depth + 1,
            })),
          ];

          await tx.memberClosure.createMany({
            data: closureRows,
            skipDuplicates: true,
          });
        }
      }

      return newUser;
    });

    return {
      token: signAuthToken({
        sub: result.id,
        role: 'USER',
        memberCode: result.memberCode,
        walletAddress: normalizedAddress,
      }),
      userId: result.id,
      memberCode: result.memberCode,
      referralCode: result.referralCode,
      walletAddress: normalizedAddress,
      chainId: params.chainId,
      walletProvider: params.walletProvider,
      userType: 'USER',
      verifiedAt: now.toISOString(),
    };
  }

  // In-memory fallback for local tests without DATABASE_URL
  challenge.consumedAt = now;

  const existing = memberStore.get(normalizedAddress);
  if (existing) {
    existing.chainId = params.chainId;
    existing.walletProvider = params.walletProvider;
    existing.verifiedAt = now.toISOString();
    existing.token = signAuthToken({
      sub: existing.userId,
      role: existing.userType,
      memberCode: existing.memberCode,
      walletAddress: existing.walletAddress,
    });
    return existing;
  }

  const shortHex = normalizedAddress.slice(2, 8).toUpperCase();
  const userId = crypto.randomUUID();
  const memberCode = `VELT-${shortHex}`;
  const session: VerifiedWalletSession = {
    token: signAuthToken({
      sub: userId,
      role: 'USER',
      memberCode,
      walletAddress: normalizedAddress,
    }),
    userId,
    memberCode,
    referralCode: normalizedAddress,
    walletAddress: normalizedAddress,
    chainId: params.chainId,
    walletProvider: params.walletProvider,
    userType: 'USER',
    verifiedAt: now.toISOString(),
  };

  memberStore.set(normalizedAddress, session);
  return session;
}
