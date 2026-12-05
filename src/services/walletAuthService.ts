import crypto from 'node:crypto';
import { verifyMessage } from 'ethers';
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

export function createWalletChallenge(walletAddress: string, chainId: number): WalletChallengeRecord {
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

  challengeStore.set(nonce, record);
  return record;
}

export function verifyWalletSignature(params: {
  walletAddress: string;
  chainId: number;
  nonce: string;
  signature: string;
  walletProvider: string;
}): VerifiedWalletSession {
  const normalizedAddress = params.walletAddress.toLowerCase();
  const challenge = challengeStore.get(params.nonce);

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

  challenge.consumedAt = new Date();

  const existing = memberStore.get(normalizedAddress);
  if (existing) {
    existing.chainId = params.chainId;
    existing.walletProvider = params.walletProvider;
    existing.verifiedAt = new Date().toISOString();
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
    verifiedAt: new Date().toISOString(),
  };

  memberStore.set(normalizedAddress, session);
  return session;
}
