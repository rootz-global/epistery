import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { ethers } from 'ethers';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { keyExchangeMessage, connectChallenge } from '../../client/key-exchange-message.mjs';

/**
 * Concurrency regression tests for GitHub Issue #26:
 * Per-request domain isolation across concurrent multi-domain requests.
 */
describe('Per-request domain isolation (Issue #26)', () => {
  const savedEnv = {
    HOME: process.env.HOME,
    EPISTERY_HOME: process.env.EPISTERY_HOME,
    USERPROFILE: process.env.USERPROFILE,
  };

  let tmpHome: string;
  let Epistery: any;
  let Utils: any;

  const DOMAIN_A = 'alpha.isolation.test';
  const DOMAIN_B = 'beta.isolation.test';
  const CONTRACT_A = '0x1111111111111111111111111111111111111111';
  const CONTRACT_B = '0x2222222222222222222222222222222222222222';

  const walletA = ethers.Wallet.createRandom();
  const walletB = ethers.Wallet.createRandom();
  const clientWallet = ethers.Wallet.createRandom();

  function writeDomainConfig(episteryDir: string, opts: {
    domain: string;
    wallet: ethers.Wallet;
    contractAddress: string;
    chainId: number;
    providerName: string;
    rpc: string;
  }) {
    const dir = path.join(episteryDir, opts.domain);
    fs.mkdirSync(dir, { recursive: true });
    const ini = [
      `domain=${opts.domain}`,
      `contract_address=${opts.contractAddress}`,
      '',
      '[wallet]',
      `address=${opts.wallet.address}`,
      `mnemonic=${opts.wallet.mnemonic.phrase}`,
      `publicKey=${opts.wallet.publicKey}`,
      `privateKey=${opts.wallet.privateKey}`,
      '',
      '[provider]',
      `name=${opts.providerName}`,
      `chainId=${opts.chainId}`,
      `rpc=${opts.rpc}`,
      'nativeCurrencySymbol=POL',
      'nativeCurrencyName=POL',
      'nativeCurrencyDecimals=18',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'config.ini'), ini, { mode: 0o600 });
  }

  beforeAll(async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'epistery-domain-iso-'));
    process.env.HOME = tmpHome;
    process.env.EPISTERY_HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;

    const episteryDir = path.join(tmpHome, '.epistery');
    fs.mkdirSync(episteryDir, { recursive: true });
    fs.writeFileSync(
      path.join(episteryDir, 'config.ini'),
      [
        '[default.provider]',
        'chainId=137',
        'name=Polygon Mainnet',
        'rpc=https://polygon-bor-rpc.publicnode.com',
        'nativeCurrencyName=POL',
        'nativeCurrencySymbol=POL',
        'nativeCurrencyDecimals=18',
        '',
      ].join('\n'),
    );

    writeDomainConfig(episteryDir, {
      domain: DOMAIN_A,
      wallet: walletA,
      contractAddress: CONTRACT_A,
      chainId: 137,
      providerName: 'Polygon Mainnet',
      rpc: 'https://polygon-bor-rpc.publicnode.com',
    });

    writeDomainConfig(episteryDir, {
      domain: DOMAIN_B,
      wallet: walletB,
      contractAddress: CONTRACT_B,
      chainId: 81,
      providerName: 'Japan Open Chain',
      rpc: 'https://rpc-2.japanopenchain.org:8545',
    });

    ({ Epistery } = await import('../../index.mjs'));
    ({ Utils } = await import('../../dist/utils/Utils.js'));
    Utils.ClearWalletCache(DOMAIN_A);
    Utils.ClearWalletCache(DOMAIN_B);
  });

  afterAll(() => {
    Utils?.ClearWalletCache?.(DOMAIN_A);
    Utils?.ClearWalletCache?.(DOMAIN_B);
    Object.assign(process.env, savedEnv);
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('isolates interleaved concurrent requests across Domain A and Domain B with forced async yields', async () => {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());

    const epistery = await Epistery.connect({});
    await epistery.attach(app, '/.well-known/epistery', { domains: 'request' });

    // Barrier guarantees Request A is suspended at an `await` while Request B
    // enters middleware and executes its handler — deterministic race trigger.
    let releaseA!: () => void;
    let notifyAEntered!: () => void;
    const aEntered = new Promise<void>((r) => { notifyAEntered = r; });
    const aCanResume = new Promise<void>((r) => { releaseA = r; });

    app.get('/interleaved', async (req: any, res) => {
      const ep = req.app.locals.epistery;
      const before = {
        singletonDomainName: ep.domainName,
        singletonContract: ep.domain?.contract_address,
        singletonSigner: ep.signer?.address,
        singletonStatusWallet: ep.buildStatus().server.walletAddress,
        reqDomainName: req.epistery.domainName,
        reqContract: req.epistery.domain?.contract_address,
        reqSigner: req.epistery.signer?.address,
      };

      if (req.hostname === DOMAIN_A) {
        notifyAEntered();
        await aCanResume;
      } else {
        await aEntered;
        // Yield once while inside Domain B's handler, then let Domain A resume
        await new Promise((r) => setTimeout(r, 10));
        releaseA();
      }

      const after = {
        singletonDomainName: ep.domainName,
        singletonContract: ep.domain?.contract_address,
        singletonSigner: ep.signer?.address,
        singletonStatusWallet: ep.buildStatus().server.walletAddress,
        reqDomainName: req.epistery.domainName,
        reqContract: req.epistery.domain?.contract_address,
        reqSigner: req.epistery.signer?.address,
      };

      res.json({ before, after });
    });

    const [resA, resB] = await Promise.all([
      request(app).get('/interleaved').set('Host', DOMAIN_A).expect(200),
      request(app).get('/interleaved').set('Host', DOMAIN_B).expect(200),
    ]);

    for (const snap of [resA.body.before, resA.body.after]) {
      expect(snap.singletonDomainName).toBe(DOMAIN_A);
      expect(snap.singletonContract).toBe(CONTRACT_A);
      expect(snap.singletonSigner).toBe(walletA.address);
      expect(snap.singletonStatusWallet).toBe(walletA.address);
      expect(snap.reqDomainName).toBe(DOMAIN_A);
      expect(snap.reqContract).toBe(CONTRACT_A);
      expect(snap.reqSigner).toBe(walletA.address);
    }

    for (const snap of [resB.body.before, resB.body.after]) {
      expect(snap.singletonDomainName).toBe(DOMAIN_B);
      expect(snap.singletonContract).toBe(CONTRACT_B);
      expect(snap.singletonSigner).toBe(walletB.address);
      expect(snap.singletonStatusWallet).toBe(walletB.address);
      expect(snap.reqDomainName).toBe(DOMAIN_B);
      expect(snap.reqContract).toBe(CONTRACT_B);
      expect(snap.reqSigner).toBe(walletB.address);
    }

    // The shared singleton outside any request was never mutated
    expect(epistery.domainName).toBeNull();
    expect(epistery.domain).toBeNull();
  });

  it('maintains zero cross-domain leakage under high-concurrency Promise.all bursts across routes', async () => {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());

    const epistery = await Epistery.connect({});
    await epistery.attach(app, '/.well-known/epistery', { domains: 'request' });

    app.get('/delayed-check', async (req: any, res) => {
      const delay = Number(req.query.delay || 0);
      await new Promise((r) => setTimeout(r, delay));
      res.json({
        domainName: epistery.domainName,
        contract: epistery.domain?.contract_address,
        chainId: String(epistery.domain?.provider?.chainId),
        signer: epistery.signer?.address,
        reqDomainName: req.epistery.domainName,
      });
    });

    const jobs: Array<Promise<void>> = [];
    for (let i = 0; i < 40; i++) {
      const isA = i % 2 === 0;
      const host = isA ? DOMAIN_A : DOMAIN_B;
      const expectedContract = isA ? CONTRACT_A : CONTRACT_B;
      const expectedWallet = isA ? walletA.address : walletB.address;
      const expectedChainId = isA ? '137' : '81';
      const delay = (i % 5) * 4;

      jobs.push(
        request(app)
          .get(`/delayed-check?delay=${delay}`)
          .set('Host', host)
          .expect(200)
          .then((res) => {
            expect(res.body.domainName).toBe(host);
            expect(res.body.reqDomainName).toBe(host);
            expect(res.body.contract).toBe(expectedContract);
            expect(res.body.chainId).toBe(expectedChainId);
            expect(res.body.signer).toBe(expectedWallet);
          }),
      );

      jobs.push(
        request(app)
          .get('/.well-known/epistery/')
          .set('Host', host)
          .expect(200)
          .then((res) => {
            expect(res.body.server.walletAddress).toBe(expectedWallet);
            expect(res.body.server.chainId).toBe(expectedChainId);
          }),
      );
    }

    await Promise.all(jobs);
  });

  it('isolates concurrent /connect handshakes and issues domain-accurate origin certificates', async () => {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());

    const epistery = await Epistery.connect({
      // Artificial async yield inside authentication hook to interleave requests
      authentication: async (clientInfo: any) => {
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, signer: clientInfo.signerAddress };
      },
    });
    await epistery.attach(app, '/.well-known/epistery', { domains: 'request' });

    async function makePayload(host: string) {
      const challenge = connectChallenge({
        aud: host,
        ts: Date.now(),
        nonce: ethers.utils.hexlify(ethers.utils.randomBytes(32)),
      });
      const message = keyExchangeMessage({ address: clientWallet.address, challenge });
      const signature = await clientWallet.signMessage(message);
      return {
        signerAddress: clientWallet.address,
        signerPublicKey: clientWallet.publicKey,
        contractAddress: null,
        challenge,
        message,
        signature,
        walletSource: 'browser',
      };
    }

    const [payloadA, payloadB] = await Promise.all([
      makePayload(DOMAIN_A),
      makePayload(DOMAIN_B),
    ]);

    const [resA, resB] = await Promise.all([
      request(app).post('/.well-known/epistery/connect').set('Host', DOMAIN_A).send(payloadA).expect(200),
      request(app).post('/.well-known/epistery/connect').set('Host', DOMAIN_B).send(payloadB).expect(200),
    ]);

    expect(resA.body.serverAddress).toBe(walletA.address);
    expect(resA.body.certificate).toBeTruthy();
    expect(resA.body.certificate.domain).toBe(DOMAIN_A);

    expect(resB.body.serverAddress).toBe(walletB.address);
    expect(resB.body.certificate).toBeTruthy();
    expect(resB.body.certificate.domain).toBe(DOMAIN_B);
  });

  it('isolates concurrent FIDO blob writes and reads per domain without shared Config races', async () => {
    const app = express();
    app.use(cookieParser());

    const epistery = await Epistery.connect({});
    await epistery.attach(app, '/.well-known/epistery', { domains: 'request' });

    const blobA = {
      credentialId: 'cred-alpha-1',
      rivetAddress: walletA.address,
      publicKey: '0x04aabb',
      ciphertext: '0xaaaa',
      iv: '0x1111',
    };
    const blobB = {
      credentialId: 'cred-beta-1',
      rivetAddress: walletB.address,
      publicKey: '0x04ccdd',
      ciphertext: '0xbbbb',
      iv: '0x2222',
    };

    await Promise.all([
      request(app).post('/.well-known/epistery/fido/blob').set('Host', DOMAIN_A).send(blobA).expect(200),
      request(app).post('/.well-known/epistery/fido/blob').set('Host', DOMAIN_B).send(blobB).expect(200),
    ]);

    const [readA, readB, crossAB, crossBA] = await Promise.all([
      request(app).get('/.well-known/epistery/fido/blob/cred-alpha-1').set('Host', DOMAIN_A).expect(200),
      request(app).get('/.well-known/epistery/fido/blob/cred-beta-1').set('Host', DOMAIN_B).expect(200),
      request(app).get('/.well-known/epistery/fido/blob/cred-beta-1').set('Host', DOMAIN_A).expect(404),
      request(app).get('/.well-known/epistery/fido/blob/cred-alpha-1').set('Host', DOMAIN_B).expect(404),
    ]);

    expect(readA.body.ciphertext).toBe('0xaaaa');
    expect(readB.body.ciphertext).toBe('0xbbbb');
    expect(crossAB.status).toBe(404);
    expect(crossBA.status).toBe(404);
  });

  it('caches server wallets per domain and handles concurrent cold Utils.GetDomainInfo / forDomain cleanly', async () => {
    Utils.ClearWalletCache(DOMAIN_A);
    Utils.ClearWalletCache(DOMAIN_B);

    const epistery = await Epistery.connect({});

    const [scopedA1, scopedB1, scopedA2, infoA, infoB] = await Promise.all([
      epistery.forDomain(DOMAIN_A),
      epistery.forDomain(DOMAIN_B),
      epistery.forDomain(DOMAIN_A),
      Utils.GetDomainInfo(DOMAIN_A),
      Utils.GetDomainInfo(DOMAIN_B),
    ]);

    // Same domain returns the cached scoped instance and cached wallet
    expect(scopedA1).toBe(scopedA2);
    expect(scopedA1.domainName).toBe(DOMAIN_A);
    expect(scopedA1.domain.contract_address).toBe(CONTRACT_A);
    expect(scopedA1.signer.address).toBe(walletA.address);

    expect(scopedB1.domainName).toBe(DOMAIN_B);
    expect(scopedB1.domain.contract_address).toBe(CONTRACT_B);
    expect(scopedB1.signer.address).toBe(walletB.address);

    // Separate Config instances per domain
    expect(scopedA1.config).not.toBe(scopedB1.config);

    // Concurrent GetDomainInfo calls never cross-contaminate
    expect(infoA.domain).toBe(DOMAIN_A);
    expect(infoA.contract_address).toBe(CONTRACT_A);
    expect(infoB.domain).toBe(DOMAIN_B);
    expect(infoB.contract_address).toBe(CONTRACT_B);

    // Repeated signer accesses return the exact same cached Wallet object
    expect(scopedA1.signer).toBe(Utils.GetServerWalletFor(DOMAIN_A));
    expect(scopedB1.signer).toBe(Utils.GetServerWalletFor(DOMAIN_B));
  });

  it('preserves configured wallet and avoids creating duplicate directories when setDomain receives mixed-case domain', async () => {
    const mixedDomain = 'Example.Com';
    const mixedWallet = ethers.Wallet.createRandom();
    const episteryDir = path.join(tmpHome, '.epistery');

    // LocalConfig normalizes paths to lowercase on disk; seed the config as
    // LocalConfig stores it and verify setDomain('Example.Com') reuses the
    // existing wallet without minting a new one or creating an extra directory.
    writeDomainConfig(episteryDir, {
      domain: mixedDomain.toLowerCase(),
      wallet: mixedWallet,
      contractAddress: '0x3333333333333333333333333333333333333333',
      chainId: 137,
      providerName: 'Polygon Mainnet',
      rpc: 'https://polygon-bor-rpc.publicnode.com',
    });

    const dirsBefore = fs.readdirSync(episteryDir).sort();
    Utils.ClearWalletCache(mixedDomain);

    const epistery = await Epistery.connect({});
    await epistery.setDomain(mixedDomain);

    expect(epistery.domainName).toBe(mixedDomain);
    expect(epistery.domain?.wallet?.address).toBe(mixedWallet.address);
    expect(epistery.signer?.address).toBe(mixedWallet.address);
    expect(Utils.GetServerWalletFor(mixedDomain)?.address).toBe(mixedWallet.address);
    expect(Utils.GetServerWalletFor(mixedDomain.toLowerCase())?.address).toBe(mixedWallet.address);

    const dirsAfter = fs.readdirSync(episteryDir).sort();
    expect(dirsAfter).toEqual(dirsBefore);

    Utils.ClearWalletCache(mixedDomain);
  });
});
