import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import {
  applyDailyCapAndExcess,
  calculateDiamondCombinedIncome,
  calculateTopupSplit,
  calculateWithdrawalPreview,
} from '../src/services/rewardCalculatorService';
import { DEFAULT_BODH_RULE_CONFIG } from '../src/types/rules';

describe('BODH Final Consolidated Plan & Dynamic Super Admin Rules', () => {
  it('splits $100 top-up into $40 Salary and $60 System across 5 pools', () => {
    const res = calculateTopupSplit(100, DEFAULT_BODH_RULE_CONFIG);
    expect(res.salaryWallet).toBe(40);
    expect(res.systemPool).toBe(60);
    expect(res.pools.matching).toBe(18);
    expect(res.pools.globalTeam).toBe(22.5);
    expect(res.pools.globalTeamSplit.uplineLevels).toBe(15);
    expect(res.pools.globalTeamSplit.downlineLevels).toBe(15);
    expect(res.pools.globalTeamSplit.uplinePool).toBe(11.25);
    expect(res.pools.globalTeamSplit.downlinePool).toBe(11.25);
    expect(res.pools.levelIncome).toBe(9);
    expect(res.pools.vipPool).toBe(6);
    expect(res.pools.diamondPool).toBe(4.5);
  });

  it('calculates custom flexible top-up amount ($174) proportionally using 40:60 and pool percentages', () => {
    const res = calculateTopupSplit(174, DEFAULT_BODH_RULE_CONFIG);
    expect(res.salaryWallet).toBe(69.6);
    expect(res.systemPool).toBe(104.4);
    expect(res.pools.matching).toBe(31.32);
    expect(res.pools.globalTeam).toBe(39.15);
    expect(res.pools.levelIncome).toBe(15.66);
    expect(res.pools.vipPool).toBe(10.44);
    expect(res.pools.diamondPool).toBe(7.83);
  });

  it('applies $1,000/day Normal Member cap with 60:40 excess split ($1,350 example)', () => {
    const res = applyDailyCapAndExcess(1350, 1000, DEFAULT_BODH_RULE_CONFIG);
    expect(res.mainWalletCredit).toBe(1000);
    expect(res.excessAmount).toBe(350);
    expect(res.excessToSystem).toBe(210);
    expect(res.excessToSalary).toBe(140);
  });

  it('applies combined Diamond, Double Diamond, and Triple Diamond daily caps', () => {
    const d1 = calculateDiamondCombinedIncome({
      diamondPoolIncome: 1500,
      otherEligibleIncome: 1000,
      tier: 'DIAMOND',
      config: DEFAULT_BODH_RULE_CONFIG,
    });
    expect(d1.mainWalletCredit).toBe(2000);
    expect(d1.excessToSystem).toBe(300);
    expect(d1.excessToSalary).toBe(200);

    const d2 = calculateDiamondCombinedIncome({
      diamondPoolIncome: 2000,
      otherEligibleIncome: 1500,
      tier: 'DOUBLE_DIAMOND',
      config: DEFAULT_BODH_RULE_CONFIG,
    });
    expect(d2.mainWalletCredit).toBe(3000);
    expect(d2.excessToSystem).toBe(300);
    expect(d2.excessToSalary).toBe(200);

    const d3 = calculateDiamondCombinedIncome({
      diamondPoolIncome: 3000,
      otherEligibleIncome: 1500,
      tier: 'TRIPLE_DIAMOND',
      config: DEFAULT_BODH_RULE_CONFIG,
    });
    expect(d3.mainWalletCredit).toBe(4000);
    expect(d3.excessToSystem).toBe(300);
    expect(d3.excessToSalary).toBe(200);
  });

  it('enforces strict JWT RBAC: rejects unauthenticated/wrong-role access and allows Super Admin email/password login', async () => {
    const app = createApp();

    // Unauthenticated request must return 401
    const unauth = await request(app).get('/api/v1/super-admin/rules');
    expect(unauth.status).toBe(401);

    // Login as ADMIN (Employee) via email + password
    const adminLogin = await request(app).post('/api/v1/auth/admin/login').send({
      email: 'admin@veltrons.io',
      password: 'Veltrons@Admin2026!',
    });
    expect(adminLogin.status).toBe(200);
    const adminToken = adminLogin.body.data.token as string;

    // ADMIN can access /admin/overview
    const adminRes = await request(app)
      .get('/api/v1/admin/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);

    // ADMIN CANNOT access /super-admin/rules (403 FORBIDDEN)
    const adminForbidden = await request(app)
      .get('/api/v1/super-admin/rules')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminForbidden.status).toBe(403);

    // Login as SUPER_ADMIN via email + password
    const superLogin = await request(app).post('/api/v1/auth/admin/login').send({
      email: 'superadmin@veltrons.io',
      password: 'Veltrons@Super2026!',
    });
    expect(superLogin.status).toBe(200);
    const superToken = superLogin.body.data.token as string;

    // SUPER_ADMIN can read and dynamically update rules (e.g., 5% withdrawal commission)
    const getRes = await request(app)
      .get('/api/v1/super-admin/rules')
      .set('Authorization', `Bearer ${superToken}`);
    expect(getRes.status).toBe(200);
    const initialVersion = getRes.body.data.active.version as number;
    expect(initialVersion).toBeGreaterThanOrEqual(1);

    const updatedConfig = structuredClone(DEFAULT_BODH_RULE_CONFIG);
    updatedConfig.general.withdrawalCommissionPct = 5;
    updatedConfig.topupSplit.salaryWalletPct = 35;
    updatedConfig.topupSplit.systemDistributionPct = 65;

    const putRes = await request(app)
      .put('/api/v1/super-admin/rules')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ config: updatedConfig, note: 'Enable 5% withdrawal commission' });

    expect(putRes.status).toBe(200);
    expect(putRes.body.data.version).toBe(initialVersion + 1);
    expect(putRes.body.data.config.general.withdrawalCommissionPct).toBe(5);

    const withdrawPreview = calculateWithdrawalPreview(100, putRes.body.data.config);
    expect(withdrawPreview.payoutGrossUsdt).toBe(50);
    expect(withdrawPreview.commissionUsdt).toBe(2.5);
    expect(withdrawPreview.netPayoutUsdt).toBe(47.5);
    expect(withdrawPreview.reinvestUsdt).toBe(50);
    expect(withdrawPreview.reinvestSplit?.salaryWallet).toBe(17.5);
    expect(withdrawPreview.reinvestSplit?.systemPool).toBe(32.5);
  });

  it('splits $15 withdrawal into $7.50 payout (50%) + $7.50 auto-reinvest (40% Salary / 60% System)', () => {
    const wd = calculateWithdrawalPreview(15, DEFAULT_BODH_RULE_CONFIG);
    expect(wd.payoutGrossUsdt).toBe(7.5);
    expect(wd.netPayoutUsdt).toBe(7.5);
    expect(wd.reinvestUsdt).toBe(7.5);
    expect(wd.reinvestSplit?.salaryWallet).toBe(3);
    expect(wd.reinvestSplit?.systemPool).toBe(4.5);
  });

  it('rejects invalid percentage splits that do not sum to 100%', async () => {
    const app = createApp();
    const superLogin = await request(app).post('/api/v1/auth/admin/login').send({
      email: 'superadmin@veltrons.io',
      password: 'Veltrons@Super2026!',
    });
    const superToken = superLogin.body.data.token as string;

    const invalidConfig = structuredClone(DEFAULT_BODH_RULE_CONFIG);
    invalidConfig.topupSplit.salaryWalletPct = 50; // 50 + 60 = 110%

    const res = await request(app)
      .put('/api/v1/super-admin/rules')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ config: invalidConfig });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('RULE_VALIDATION_ERROR');
  });
});
