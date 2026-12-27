import { ethers } from 'ethers';
import { Config } from './Config';
import { DomainConfig } from './types';
import { chainFor, rootProvider } from '../chains';
import { withPeerCapability } from './PeerCapability';

export class Utils {
  private static config: Config;
  private static serverWallet: ethers.Wallet| null = null;
  // Per-domain wallet cache and in-flight init deduplication. Without these,
  // concurrent cold/warm InitServerWallet() calls mutate shared Config state
  // or race to create duplicate wallets for the same domain.
  private static walletCache: Map<string, ethers.Wallet> = new Map();
  private static walletInitInFlight: Map<string, Promise<ethers.Wallet | null>> = new Map();

  public static async InitServerWallet(domain: string = 'localhost'): Promise<ethers.Wallet | null> {
    const key = domain.toLowerCase();
    // Fast path: return cached wallet for this domain. Avoids both the
    // wallet-rebuild cost and any config IO.
    const cached = this.walletCache.get(key);
    if (cached) {
      this.serverWallet = cached;
      return cached;
    }

    const inFlight = this.walletInitInFlight.get(key);
    if (inFlight) {
      return inFlight;
    }

    const initPromise = (async (): Promise<ethers.Wallet | null> => {
      try {
        // Use a request-local Config so concurrent initializations for
        // different domains never race on a shared static Config path/data.
        const config = new Config();

        // Load domain config
        await config.setPath(domain);

        // What the file holds is kept; only a missing `domain` is filled in, so a
        // config without that line never loses the wallet it already carries.
        const domainConfig = { ...config.data, domain: config.data.domain || domain };

        // A domain that names no provider uses the root's (rootProvider — the
        // one rule for where that block lives). Read, not switched to: the
        // config stays on the domain path.
        if (!domainConfig.provider) {
          domainConfig.provider = rootProvider(await config.read('/'));
        }

        if (!domainConfig.wallet) {
          console.log(`No wallet found for domain: ${domain}, creating new wallet...`);

          const wallet = ethers.Wallet.createRandom();

          domainConfig.wallet = {
            address: wallet.address,
            mnemonic: wallet.mnemonic?.phrase || '',
            publicKey: wallet.publicKey,
            privateKey: wallet.privateKey,
          };

          // Strip any keys still undefined before persist — Config.save()
          // serializes undefined as the literal string "undefined", which
          // becomes truthy on reload and trips downstream consumers (the
          // chainFor throw we chased). Belt-and-suspenders against any
          // other field that could be undefined here in the future.
          for (const k of Object.keys(domainConfig) as Array<keyof typeof domainConfig>) {
            if (domainConfig[k] === undefined) delete domainConfig[k];
          }

          config.data = domainConfig;
          await config.save();

          console.log(`[debug] Created new wallet for domain: ${domain}`);
          console.log(`[debug] Wallet address: ${wallet.address}`);
        }

        if (domainConfig.wallet) {
          // No provider is no chain: a domain is connected on its configured chain
          // or not at all, never silently on a default mainnet endpoint.
          if (!domainConfig.provider) throw new Error(`domain "${domain}" names no provider — set [provider] in its config or [default.provider] at the root`);
          const chain = chainFor(domainConfig.provider);
          const serverWallet = withPeerCapability(
            ethers.Wallet.fromMnemonic(domainConfig.wallet.mnemonic).connect(chain.provider));
          this.walletCache.set(key, serverWallet);
          this.serverWallet = serverWallet;

          console.log(`Server wallet initialized for domain: ${domain}`);
          console.log(`Wallet address: ${domainConfig.wallet.address}`);
          console.log(`Provider: ${domainConfig.provider?.name}`);

          return serverWallet;
        }

        return null;
      } catch (error) {
        console.error('Error initializing server wallet:', error);
        return null;
      }
    })().finally(() => {
      this.walletInitInFlight.delete(key);
    });

    this.walletInitInFlight.set(key, initPromise);
    return initPromise;
  }

  public static GetServerWallet(): ethers.Wallet | null {
    return this.serverWallet;
  }

  /**
   * Synchronous accessor for a domain's already-initialized wallet, read from
   * the per-domain cache. Returns null if InitServerWallet(domain) has not been
   * awaited yet. This lets the synchronous `get signer()` getter survive the
   * async migration: setDomain() awaits InitServerWallet to warm the cache, and
   * the getter reads it here without re-entering async config IO.
   */
  public static GetServerWalletFor(domain: string): ethers.Wallet | null {
    return this.walletCache.get(domain.toLowerCase()) || null;
  }

  /**
   * Clear cached server wallet(s) — useful when a domain's config changes on
   * disk or between test fixtures.
   */
  public static ClearWalletCache(domain?: string): void {
    if (domain) {
      this.walletCache.delete(domain.toLowerCase());
    } else {
      this.walletCache.clear();
    }
  }

  public static GetConfig(): Config {
    if (!this.config) {
      this.config = new Config();
    }
    return this.config;
  }

  public static async GetDomainInfo(domain: string = 'localhost'): Promise<DomainConfig> {
    // Use a call-local Config and stateless read() so concurrent calls for
    // different domains never overwrite each other's path/data.
    const config = new Config();
    const domainConfig = await config.read(`/${domain}`);

    if (!domainConfig.domain)
      return {domain: domain};

    // Provider falls back to root config, same as InitServerWallet. Single-
    // domain apps (App, Relay, Scan) declare their provider once at root
    // [provider] and share it; epistery-host keeps a shared default at
    // [default.provider] that hosted domains may override. Without this,
    // epistery.domain.provider is undefined for those apps and callers that
    // read epistery.domain.provider.rpc (e.g. connect's on-chain contract
    // verification) get no RPC.
    if (!domainConfig.provider) {
      const rootData = await config.read('/');
      domainConfig.provider = rootData.default?.provider ?? rootData.provider;
    }

    return domainConfig;
  }

}
