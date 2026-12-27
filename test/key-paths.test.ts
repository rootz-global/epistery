import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { ethers } from 'ethers';
import { LocalConfig, RemoteConfig } from '../dist/utils/Config.js';
import { Utils } from '../dist/utils/Utils.js';
// @ts-ignore - plain JS route module
import fidoRoutes from '../routes/fido.mjs';
// @ts-ignore - plain browser module; its window/navigator uses are inside methods or guarded
import { FidoWallet } from '../client/wallet.js';

// The paths that could destroy a key: each answers "absent" only when the thing
// is truly absent, and never lets a failed read become the base of a write.

const savedEnv = { HOME: process.env.HOME, EPISTERY_HOME: process.env.EPISTERY_HOME, USERPROFILE: process.env.USERPROFILE };
let home: string;
beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'epistery-key-paths-'));
  process.env.HOME = home; process.env.EPISTERY_HOME = home; process.env.USERPROFILE = home;
});
afterAll(() => {
  Object.assign(process.env, savedEnv);
  fs.rmSync(home, { recursive: true, force: true });
});

describe('Config — no home is an error, a remote 404 is ENOENT', () => {
  it('refuses to resolve ~/.epistery against the working directory when HOME is unset', () => {
    const keep = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    delete process.env.HOME; delete process.env.USERPROFILE;
    try {
      expect(() => new LocalConfig()).toThrow(/is not set/);
    } finally {
      Object.assign(process.env, keep);
    }
  });

  it('a remote file the authority does not hold throws with code ENOENT; other failures carry no such code', async () => {
    const rc: any = new RemoteConfig('http://authority.invalid', '0x' + '11'.repeat(20), async () => '0x', '');
    rc.authedFetch = async () => new Response(null, { status: 404 });
    await expect(rc.readFile('x.json')).rejects.toMatchObject({ code: 'ENOENT' });
    rc.authedFetch = async () => new Response(null, { status: 503 });
    const err: any = await rc.readFile('x.json').catch((e: any) => e);
    expect(err.code).toBeUndefined();
    expect(err.message).toMatch(/503/);
  });
});

describe('InitServerWallet — a config without domain= keeps its wallet', () => {
  it('reuses the stored wallet instead of minting over it', async () => {
    const domain = 'keep-wallet.test';
    const stored = ethers.Wallet.createRandom();
    const dir = path.join(home, '.epistery', domain);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.ini'),
      `[wallet]\naddress=${stored.address}\nmnemonic=${stored.mnemonic.phrase}\npublicKey=${stored.publicKey}\nprivateKey=${stored.privateKey}\n` +
      `[provider]\nchainId=137\nname=Polygon Mainnet\nrpc=http://127.0.0.1:1/\n`);
    const w = await Utils.InitServerWallet(domain);
    expect(w?.address).toBe(stored.address);
    expect(fs.readFileSync(path.join(dir, 'config.ini'), 'utf8')).toContain(stored.address);
  });
});

describe('fido routes — a backup is never replaced, and "none" means none', () => {
  const app = express();
  app.use('/fido', fidoRoutes({ domainName: 'fido.test' }));
  const blob = (over: any = {}) => ({
    credentialId: 'cred-abc_123', rivetAddress: ethers.Wallet.createRandom().address,
    publicKey: '0x04' + 'ab'.repeat(64), ciphertext: '0x' + 'cd'.repeat(48), iv: '0x' + 'ef'.repeat(12), label: 'phone', ...over,
  });

  it('answers 404 for a backup that does not exist', async () => {
    await request(app).get('/fido/blob/never-stored_1').expect(404);
  });

  it('stores a new backup, accepts the same one again, and refuses a different one', async () => {
    const first = blob();
    await request(app).post('/fido/blob').send(first).expect(200);
    const again = await request(app).post('/fido/blob').send(first).expect(200);
    expect(again.body.already).toBe(true);
    await request(app).post('/fido/blob').send({ ...first, ciphertext: '0x' + '99'.repeat(48) }).expect(409);
    const read = await request(app).get(`/fido/blob/${first.credentialId}`).expect(200);
    expect(read.body.ciphertext).toBe(first.ciphertext);
  });

  it('answers 502, not 404, when the backup cannot be read', async () => {
    const dir = path.join(home, '.epistery', 'fido.test', 'fido', 'unreadable_1.json');
    fs.mkdirSync(dir, { recursive: true });   // a directory where the file should be
    await request(app).get('/fido/blob/unreadable_1').expect(502);
  });
});

describe('FidoWallet — root path from the witness; a failed fetch is not "no blob"', () => {
  it('has no guessed root path', () => {
    const keep = FidoWallet.rootPath;
    FidoWallet.rootPath = null;
    try { expect(() => FidoWallet._rootPath()).toThrow(/no root path/); }
    finally { FidoWallet.rootPath = keep; }
  });

  it('fetchBlob: 404 → null, any other failure throws', async () => {
    FidoWallet.rootPath = '';
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(async () => new Response('', { status: 404 })) as any;
      expect(await FidoWallet.fetchBlob('c1')).toBeNull();
      globalThis.fetch = vi.fn(async () => new Response('', { status: 502 })) as any;
      await expect(FidoWallet.fetchBlob('c1')).rejects.toThrow(/could not read/);
      globalThis.fetch = vi.fn(async () => { throw new TypeError('network down'); }) as any;
      await expect(FidoWallet.fetchBlob('c1')).rejects.toThrow(/network down/);
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ciphertext: '0x01', iv: '0x02', rivetAddress: '0xabc' }), { status: 200 })) as any;
      expect((await FidoWallet.fetchBlob('c1'))?.ciphertext).toBe('0x01');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
