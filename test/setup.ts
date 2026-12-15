import { ethers } from 'ethers';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';

/**
 * Global test setup
 * Runs once before all tests
 */
export default async function globalSetup() {
  console.log('\n=== Epistery Test Suite Setup ===\n');

  // 0. Load .test.env file FIRST before importing fixtures
  const testEnvPath = path.resolve(__dirname, '..', '.test.env');
  if (fs.existsSync(testEnvPath)) {
    dotenv.config({ path: testEnvPath });
    console.log(`Loaded test env: ${testEnvPath}`);
  } else {
    throw new Error(
      `.test.env file not found at ${testEnvPath}\n` +
      'Copy .test.env.example to .test.env and fill in the values.'
    );
  }

  // The chain: the developer's own, from epistery Config (~/.epistery/config.ini),
  // read through core exactly as a service reads it — its default chain and that
  // chain's server provider (our own node). Read BEFORE HOME is redirected below.
  // Handed to the test processes through TEST_PROVIDER_*, which nothing else sets.
  const core = await import('../index.mjs');
  const chain = core.providerConfigFor(await core.defaultChain());
  process.env.TEST_PROVIDER_NAME = String(chain.name);
  process.env.TEST_PROVIDER_CHAIN_ID = String(chain.chainId);
  process.env.TEST_PROVIDER_RPC = String(chain.rpc);
  process.env.TEST_PROVIDER_CURRENCY_SYMBOL = String(chain.nativeCurrencySymbol);
  process.env.TEST_PROVIDER_CURRENCY_NAME = String(chain.nativeCurrencyName);
  process.env.TEST_PROVIDER_CURRENCY_DECIMALS = String(chain.nativeCurrencyDecimals);
  console.log(`Chain from epistery Config: ${chain.name} (${chain.chainId}) via ${new URL(chain.rpc).host}`);

  // Now import fixtures after env is loaded
  const { TEST_WALLETS, TEST_PROVIDER } = await import('./fixtures/wallets');

  // 1. Override HOME to use test config directory
  const testConfigPath = path.resolve(__dirname, 'config');
  process.env.EPISTERY_HOME = testConfigPath;
  process.env.HOME = testConfigPath;
  process.env.USERPROFILE = testConfigPath; // Windows compatibility

  console.log(`Config directory: ${testConfigPath}`);

  // 2. Set required environment variables
  process.env.CHAIN_RPC_URL = TEST_PROVIDER.rpc;
  process.env.CHAIN_ID = String(TEST_PROVIDER.chainId);
  process.env.SERVER_DOMAIN = 'localhost';

  // 3. Generate test config files from environment variables.
  // Config reads HOME/.epistery (configDir = join(HOME, '.epistery')), so the
  // fixtures must live under .epistery — NOT directly under HOME. (They used to
  // be written one level too high, so Config never saw them and auto-seeded
  // defaults + random wallets.)
  const episteryDir = path.join(testConfigPath, '.epistery');
  const localhostDir = path.join(episteryDir, 'localhost');
  fs.mkdirSync(localhostDir, { recursive: true });

  // Write root config
  const rootConfig = `[profile]
name=Test Profile
email=test@epistery.test

[default.provider]
chainId=${TEST_PROVIDER.chainId}
name=${TEST_PROVIDER.name}
rpc=${TEST_PROVIDER.rpc}
nativeCurrencyName=${TEST_PROVIDER.nativeCurrencyName}
nativeCurrencySymbol=${TEST_PROVIDER.nativeCurrencySymbol}
nativeCurrencyDecimals=${TEST_PROVIDER.nativeCurrencyDecimals}

[cli]
default_domain=localhost
`;
  fs.writeFileSync(path.join(episteryDir, 'config.ini'), rootConfig);

  // Write localhost domain config
  const localhostConfig = `domain=localhost

[wallet]
address=${TEST_WALLETS.server.address}
mnemonic=${TEST_WALLETS.server.mnemonic}
publicKey=${TEST_WALLETS.server.publicKey}
privateKey=${TEST_WALLETS.server.privateKey}

[provider]
name=${TEST_PROVIDER.name}
chainId=${TEST_PROVIDER.chainId}
rpc=${TEST_PROVIDER.rpc}
nativeCurrencySymbol=${TEST_PROVIDER.nativeCurrencySymbol}
nativeCurrencyName=${TEST_PROVIDER.nativeCurrencyName}
nativeCurrencyDecimals=${TEST_PROVIDER.nativeCurrencyDecimals}
`;
  fs.writeFileSync(path.join(localhostDir, 'config.ini'), localhostConfig);

  console.log('Test config files: chain from epistery Config, wallets from .test.env');

  // 4. Verify the chain answers, and is the chain Config named
  const provider = new ethers.providers.JsonRpcProvider(TEST_PROVIDER.rpc);
  try {
    const network = await provider.getNetwork();
    console.log(`Connected to: ${network.name} (chainId: ${network.chainId})`);

    if (network.chainId !== TEST_PROVIDER.chainId) {
      throw new Error(`Chain ID mismatch: expected ${TEST_PROVIDER.chainId}, got ${network.chainId}`);
    }
  } catch (error) {
    console.error('Failed to connect to the configured chain:', error);
    throw new Error(`The chain in epistery Config (${TEST_PROVIDER.name}, ${new URL(TEST_PROVIDER.rpc).host}) did not answer.`);
  }

  // 5. Server wallet balance — informational; only tests that write the chain spend it
  const serverBalance = await provider.getBalance(TEST_WALLETS.server.address);
  const balanceInPol = ethers.utils.formatEther(serverBalance);
  console.log(`Server wallet balance: ${balanceInPol} ${TEST_PROVIDER.nativeCurrencySymbol}`);

  if (serverBalance.lt(ethers.utils.parseEther('0.01'))) {
    console.warn(`\nWARNING: server wallet ${TEST_WALLETS.server.address} has a low balance on ${TEST_PROVIDER.name}; tests that write the chain will fail.\n`);
  }

  console.log('\n=== Setup Complete ===\n');
}
