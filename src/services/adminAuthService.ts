import crypto from 'node:crypto';
import type { UserType } from '../types/rules';
import { signAuthToken } from './jwtService';

interface AdminAccount {
  id: string;
  email: string;
  passwordSalt: string;
  passwordHash: string;
  role: Extract<UserType, 'SUPER_ADMIN' | 'ADMIN'>;
  memberCode: string;
  name: string;
}

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

const DEV_SUPER_PASS = 'Veltrons@Super2026!';
const DEV_ADMIN_PASS = 'Veltrons@Admin2026!';

function buildAdminAccounts(): AdminAccount[] {
  const isProd = process.env.NODE_ENV === 'production';
  const isTest = process.env.NODE_ENV === 'test';
  const superEmail = isTest
    ? 'superadmin@veltrons.io'
    : (process.env.SUPER_ADMIN_EMAIL || 'superadmin@veltrons.io').toLowerCase();
  const superPassword = isTest
    ? DEV_SUPER_PASS
    : process.env.SUPER_ADMIN_PASSWORD || (isProd ? '' : DEV_SUPER_PASS);
  const superSalt = isTest
    ? 'veltrons-super-salt'
    : process.env.SUPER_ADMIN_PASSWORD_SALT || 'veltrons-super-salt';

  const adminEmail = isTest
    ? 'admin@veltrons.io'
    : (process.env.ADMIN_EMAIL || 'admin@veltrons.io').toLowerCase();
  const adminPassword = isTest
    ? DEV_ADMIN_PASS
    : process.env.ADMIN_PASSWORD || (isProd ? '' : DEV_ADMIN_PASS);
  const adminSalt = isTest
    ? 'veltrons-admin-salt'
    : process.env.ADMIN_PASSWORD_SALT || 'veltrons-admin-salt';

  if (
    isProd &&
    (!superPassword ||
      superPassword === DEV_SUPER_PASS ||
      !adminPassword ||
      adminPassword === DEV_ADMIN_PASS)
  ) {
    throw new Error(
      'SECURITY_CONFIG_ERROR: Production SUPER_ADMIN_PASSWORD and ADMIN_PASSWORD must be configured'
    );
  }

  return [
    {
      id: 'usr-super-1',
      email: superEmail,
      passwordSalt: superSalt,
      passwordHash: hashPassword(superPassword, superSalt),
      role: 'SUPER_ADMIN',
      memberCode: 'VELT-SUPER1',
      name: 'Veltrons Super Admin',
    },
    {
      id: 'usr-admin-1',
      email: adminEmail,
      passwordSalt: adminSalt,
      passwordHash: hashPassword(adminPassword, adminSalt),
      role: 'ADMIN',
      memberCode: 'VELT-EMP001',
      name: 'Veltrons Staff Admin',
    },
  ];
}

export function authenticateAdmin(email: string, password: string) {
  const normalized = email.trim().toLowerCase();
  const accounts = buildAdminAccounts();
  const account = accounts.find((acc) => acc.email === normalized);

  if (!account) {
    throw new Error('INVALID_CREDENTIALS');
  }

  const candidateHash = Buffer.from(hashPassword(password, account.passwordSalt), 'hex');
  const storedHash = Buffer.from(account.passwordHash, 'hex');

  if (
    candidateHash.length !== storedHash.length ||
    !crypto.timingSafeEqual(candidateHash, storedHash)
  ) {
    throw new Error('INVALID_CREDENTIALS');
  }

  const token = signAuthToken({
    sub: account.id,
    role: account.role,
    memberCode: account.memberCode,
    email: account.email,
  });

  return {
    token,
    user: {
      id: account.id,
      email: account.email,
      name: account.name,
      role: account.role,
      memberCode: account.memberCode,
    },
  };
}
