import { Wallet } from 'ethers';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';

describe('Wallet Signature Auth & Packages API', () => {
  const app = createApp();

  it('verifies a valid TokenPocket/EVM signature and blocks nonce replay', async () => {
    const testWallet = Wallet.createRandom();

    const challengeRes = await request(app)
      .post('/api/v1/wallet/challenge')
      .send({ walletAddress: testWallet.address, chainId: 56 });

    expect(challengeRes.status).toBe(200);
    expect(challengeRes.body.success).toBe(true);

    const { nonce, message } = challengeRes.body.data;
    const signature = await testWallet.signMessage(message);

    const verifyRes = await request(app).post('/api/v1/wallet/verify-signature').send({
      walletAddress: testWallet.address,
      chainId: 56,
      nonce,
      signature,
      walletProvider: 'TOKENPOCKET',
    });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.success).toBe(true);
    expect(verifyRes.body.data.walletAddress).toBe(testWallet.address.toLowerCase());
    expect(verifyRes.body.data.memberCode).toMatch(/^VELT-/);

    // Replay with same nonce must fail
    const replayRes = await request(app).post('/api/v1/wallet/verify-signature').send({
      walletAddress: testWallet.address,
      chainId: 56,
      nonce,
      signature,
      walletProvider: 'TOKENPOCKET',
    });

    expect(replayRes.status).toBe(401);
    expect(replayRes.body.error.code).toBe('CHALLENGE_ALREADY_USED');
  });

  it('GET /api/v1/packages returns dynamic BODH packages', async () => {
    const res = await request(app).get('/api/v1/packages');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.packages.length).toBeGreaterThanOrEqual(4);
    expect(res.body.data.simulationOnly).toBe(true);
  });
});
