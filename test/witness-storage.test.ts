import { describe, it, expect, beforeEach } from 'vitest';

// The witness never deletes a key it cannot load, and an unreadable record is
// an error rather than an empty list a writer would then save over.
const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k) : null),
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
};
(globalThis as any).sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

// @ts-ignore - plain browser module
const { default: Witness } = await import('../client/witness.js');

describe('witness storage', () => {
  beforeEach(() => { store.clear(); (Witness as any).instance = null; });

  it('an unreadable record throws instead of reading as empty', () => {
    store.set('epistery', '{not json');
    const w = new Witness('');
    expect(() => w.loadStorageData()).toThrow(/not readable/);
    expect(() => w.save()).toThrow(/not readable/);
    expect(store.get('epistery')).toBe('{not json');   // untouched
  });

  it('load() leaves an entry of an unknown source in storage', async () => {
    const record = { wallets: [
      { id: 'a', wallet: { source: 'local', address: '0x1' } },
      { id: 'b', wallet: { source: 'future-kind', address: '0x2' } },
    ], defaultWalletId: 'a', server: null };
    store.set('epistery', JSON.stringify(record));
    const w = new Witness('');
    await w.load();
    expect(JSON.parse(store.get('epistery')!).wallets.map((x: any) => x.id)).toEqual(['a', 'b']);
  });

  it('hands its root path to the passkey wallet', async () => {
    // @ts-ignore
    const { FidoWallet } = await import('../client/wallet.js');
    new Witness('/');
    expect(FidoWallet.rootPath).toBe('');
  });
});
