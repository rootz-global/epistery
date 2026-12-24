import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ethers } from 'ethers';
import { CliWallet } from '../src/utils/CliWallet';
import { wrapKey, unwrapKey, randomKey } from '../client/peer-cipher.mjs';

// A real CliWallet — the key core establishes for the CLI and for a rivet a server
// houses (a bot) — wraps and unwraps through the one peer construction by its
// capability (computeSharedSecret), never by handing out its key. Its config lives
// at a nested Config path, which is how a host keeps one key per housed rivet.
describe('CliWallet as a peer — capability, not key', () => {
  let home: string;
  const savedHome = process.env.HOME;
  const savedUrl = process.env.EPISTERY_CONFIG_URL;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'cliwallet-peer-'));
    process.env.HOME = home;
    delete process.env.EPISTERY_CONFIG_URL;
  });
  afterAll(() => {
    process.env.HOME = savedHome;
    if (savedUrl !== undefined) process.env.EPISTERY_CONFIG_URL = savedUrl;
    rmSync(home, { recursive: true, force: true });
  });

  it('is created at a nested Config path and loads back as the same key', async () => {
    const name = 'bots/0x' + 'b2'.repeat(20);
    const made = await CliWallet.initialize(name);
    expect(existsSync(join(home, '.epistery', name, 'config.ini'))).toBe(true);
    const loaded = await CliWallet.load(name);
    expect(loaded.address).toBe(made.address);
    expect(loaded.publicKey).toBe(made.publicKey);
  });

  it('exposes no privateKey, and wraps and unwraps with a plain wallet both ways', async () => {
    const bot = await CliWallet.load('bots/0x' + 'b2'.repeat(20));
    expect((bot as any).privateKey).toBeUndefined();
    expect(bot.canPeerEncrypt).toBe(true);
    const device = ethers.Wallet.createRandom();
    const K = randomKey();
    // The device seals a key to the bot (as the chatbot's API key / mail password are).
    const toBot = await wrapKey(K, bot.publicKey, device, ethers);
    expect(await unwrapKey(toBot, device.publicKey, bot, ethers)).toBe(K);
    // The bot seals one back.
    const fromBot = await wrapKey(K, device.publicKey, bot, ethers);
    expect(await unwrapKey(fromBot, bot.publicKey, device, ethers)).toBe(K);
  });
});
