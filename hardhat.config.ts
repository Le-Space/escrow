import "dotenv/config";
import "@fhevm/hardhat-plugin";
import "@nomicfoundation/hardhat-chai-matchers";
import "@nomicfoundation/hardhat-ethers";
import "@nomicfoundation/hardhat-verify";
import "@typechain/hardhat";
import type { HardhatUserConfig } from "hardhat/config";

// Only a Sepolia deployment reads these (see scripts/deploy-sepolia.ts and
// .env.example), from .env in the repository root, which git ignores, or from the shell,
// which wins. So whoever holds the deployer key can put it in that file and
// someone else can start the deployment without ever seeing it. Tests run on
// the in-process Hardhat network in FHEVM mock mode and need none of them.
const sepoliaRpcUrl = process.env.SEPOLIA_RPC_URL ?? "";
const deployerPrivateKey = process.env.DEPLOYER_PRIVATE_KEY;

// `npm run fork:mainnet` sets FORK=mainnet. The in-process network is then a copy of Ethereum mainnet,
// read from MAINNET_RPC_URL; nothing is sent to mainnet and no key is needed. It keeps chain id 1,
// because ZamaEthereumConfig picks the host contracts by chain id and the run must use the real ones.
const forkMainnet = process.env.FORK === "mainnet";
const mainnetRpcUrl = process.env.MAINNET_RPC_URL ?? "";
if (forkMainnet && !mainnetRpcUrl) {
  throw new Error(
    "FORK=mainnet needs MAINNET_RPC_URL: a mainnet JSON-RPC endpoint that serves state at the fork block."
  );
}
const mainnetForkBlock = process.env.MAINNET_FORK_BLOCK ? Number(process.env.MAINNET_FORK_BLOCK) : undefined;

const config: HardhatUserConfig = {
  defaultNetwork: "hardhat",
  networks: {
    // chainId 31337 is what ZamaEthereumConfig maps to the mock host contracts.
    // The blocks mined on the fork have no base fee. Without this, the first of them now and then demanded
    // more than Hardhat's own automatic fee offered, and the first transaction was refused (on 2026-12-23:
    // 210,397,064 wei demanded, 206,032,273 offered). Gas used does not depend on it.
    hardhat: forkMainnet
      ? { chainId: 1, forking: { url: mainnetRpcUrl, blockNumber: mainnetForkBlock }, initialBaseFeePerGas: 0 }
      : { chainId: 31337 },
    sepolia: {
      chainId: 11155111,
      url: sepoliaRpcUrl,
      accounts: deployerPrivateKey ? [deployerPrivateKey] : [],
    },
    // Ethereum mainnet, for the scripts that only read: preparing the deployment, checking it, verifying
    // the source. It never takes a key, DEPLOYER_PRIVATE_KEY included. The deployment is signed outside
    // Hardhat, on a Ledger through Foundry's `cast` (see "Deploy with a Ledger" in the README), so no
    // code from node_modules talks to the device.
    mainnet: {
      chainId: 1,
      url: mainnetRpcUrl,
      accounts: [],
    },
  },
  // For `npx hardhat verify`, which verifies neither here (see "Verify the source" in the README):
  // hardhat-verify 2.1.3, its last release for Hardhat 2, calls Sourcify endpoints Sourcify has
  // removed, and on Etherscan stops after its minimal input is refused. Use
  // scripts/verify-sourcify.ts and scripts/verify-etherscan.ts.
  etherscan: {
    enabled: Boolean(process.env.ETHERSCAN_API_KEY),
    apiKey: process.env.ETHERSCAN_API_KEY ?? "",
  },
  sourcify: {
    enabled: false,
  },
  paths: {
    sources: "./src",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
  solidity: {
    // Same compiler and EVM target as Zama's fhevm-hardhat-template and
    // OpenZeppelin's confidential contracts. FHEVM needs at least cancun.
    version: "0.8.27",
    settings: {
      optimizer: { enabled: true, runs: 800 },
      evmVersion: "cancun",
      metadata: { bytecodeHash: "none" },
    },
  },
  typechain: {
    outDir: "types",
    target: "ethers-v6",
  },
};

export default config;
