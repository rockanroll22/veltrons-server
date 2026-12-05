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

function buildAdminAccounts(): AdminAccount[] {
  const superEmail = (process.env.SUPER_ADMIN_EMAIL || 'superadmin@veltrons.io').toLowerCase();
  const superPassword = process.env.SUPER_ADMIN_PASSWORD || 'Veltrons@Super2026!';
  const superSalt = 'veltrons-super-salt';

  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@veltrons.io').toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || 'Veltrons@Admin2026!';
  const adminSalt = 'veltrons-admin-salt';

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
