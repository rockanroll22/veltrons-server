import crypto from 'node:crypto';
import type { UserType } from '../types/rules';

export interface AuthTokenPayload {
  sub: string;
  role: UserType;
  memberCode: string;
  email?: string;
  walletAddress?: string;
  iat: number;
  exp: number;
}

const DEV_JWT_FALLBACK = 'veltrons-dev-jwt-secret-change-in-production-32ch';

function getJwtSecret(): string {
  const configured = process.env.JWT_ACCESS_SECRET;
  if (process.env.NODE_ENV === 'production') {
    if (!configured || configured.length < 32 || configured === DEV_JWT_FALLBACK) {
      throw new Error('SECURITY_CONFIG_ERROR: JWT_ACCESS_SECRET must be set (>= 32 chars) in production');
    }
    return configured;
  }
  return configured || DEV_JWT_FALLBACK;
}

const JWT_SECRET = getJwtSecret();

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLength), 'base64').toString('utf8');
}

export function signAuthToken(
  payload: Omit<AuthTokenPayload, 'iat' | 'exp'>,
  expiresInSeconds = 60 * 60 * 8
): string {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: AuthTokenPayload = {
    ...payload,
    iat: now,
    exp: now + expiresInSeconds,
  };

  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(fullPayload));
  const signature = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest();

  return `${header}.${body}.${base64UrlEncode(signature)}`;
}

export function verifyAuthToken(token: string): AuthTokenPayload {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('INVALID_TOKEN_FORMAT');
  }

  const [header, body, sig] = parts;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest()
  );

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new Error('INVALID_TOKEN_SIGNATURE');
  }

  const decoded = JSON.parse(base64UrlDecode(body)) as AuthTokenPayload;
  const now = Math.floor(Date.now() / 1000);
  if (!decoded.exp || decoded.exp < now) {
    throw new Error('TOKEN_EXPIRED');
  }

  return decoded;
}
