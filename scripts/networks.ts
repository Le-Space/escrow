/**
 * What the deployment scripts need to know about each network the escrow is deployed to.
 *
 * The Zama host contracts and protocol ids are those @fhevm/solidity 0.11.1 compiles into the escrow
 * (config/ZamaConfig.sol), picked there by chain id. scripts/check-deployment.ts reads them back from
 * the deployed escrow's storage, so a change in that package shows up as a failed check, not as silence.
 */

import { execFileSync } from "node:child_process";
import { getAddress, isAddress, ZeroAddress } from "ethers";

export type NetworkName = "sepolia" | "mainnet";

export type EscrowNetwork = {
  name: NetworkName;
  chainId: bigint;
  /** The environment variable that holds this network's JSON-RPC endpoint. */
  rpcEnv: "SEPOLIA_RPC_URL" | "MAINNET_RPC_URL";
  /** What `confidentialProtocolId()` returns here (ZamaConfig.getConfidentialProtocolId). */
  protocolId: bigint;
  /** The token the escrow holds unless ESCROW_TOKEN names another. */
  token: { address: string; label: string };
  zama: { acl: string; coprocessor: string; kmsVerifier: string };
  explorer: string;
};

export const NETWORKS: Record<NetworkName, EscrowNetwork> = {
  sepolia: {
    name: "sepolia",
    chainId: 11155111n,
    rpcEnv: "SEPOLIA_RPC_URL",
    protocolId: 10001n,
    // Zama's confidential USDT mock: an ERC-7984 wrapper over a USDT mock with a public mint.
    token: { address: "0x4E7B06D78965594eB5EF5414c357ca21E1554491", label: "cUSDTMock" },
    zama: {
      acl: "0xf0Ffdc93b7E186bC2f8CB3dAA75D86d1930A433D",
      coprocessor: "0x92C920834Ec8941d2C77D188936E1f7A6f49c127",
      kmsVerifier: "0xbE0E383937d564D7FF0BC3b46c51f0bF8d5C311A",
    },
    explorer: "https://sepolia.etherscan.io",
  },
  mainnet: {
    name: "mainnet",
    chainId: 1n,
    rpcEnv: "MAINNET_RPC_URL",
    protocolId: 1n,
    // Zama's cUSDC, an ERC-7984 wrapper over Circle's USDC (docs.zama.org; checked on chain on 2026-12-23).
    token: { address: "0xe978F22157048E5DB8E5d07971376e86671672B2", label: "cUSDC" },
    // ZamaConfig 0.11.1 still calls these placeholders in a comment; they hold Zama's contracts, and the
    // fork run (scripts/fork-mainnet.ts) locks and pays out through them.
    zama: {
      acl: "0xcA2E8f1F656CD25C01F05d0b243Ab1ecd4a8ffb6",
      coprocessor: "0xD82385dADa1ae3E969447f20A3164F6213100e75",
      kmsVerifier: "0x77627828a55156b04Ac0DC0eb30467f1a552BB03",
    },
    explorer: "https://etherscan.io",
  },
};

/**
 * Where @fhevm/solidity keeps the escrow's Zama config: ACL, coprocessor and KMS verifier in three
 * consecutive slots. keccak256(abi.encode(uint256(keccak256("confidential.storage.config")) - 1)) &
 * ~bytes32(uint256(0xff)), as lib/Impl.sol 0.11.1 gives it.
 */
export const ZAMA_CONFIG_SLOT = 0x9e7b61f58c47dc699ac88507c4f5bb9f121c03808c5676a8078fe583e4649700n;

// ----- Shared by the deployment scripts -------------------------------------------------------------

/** An address from the environment, or the fallback; refused if malformed or zero. */
export function addressFromEnv(name: string, fallback?: string): string {
  const raw = process.env[name]?.trim() || fallback;
  if (!raw) {
    throw new Error(`${name} is required.`);
  }
  if (!isAddress(raw)) {
    throw new Error(`${name} is not an address: ${raw}`);
  }
  const address = getAddress(raw);
  if (address === ZeroAddress) {
    throw new Error(`${name} must not be the zero address.`);
  }
  return address;
}

/**
 * The commit this directory's build comes from, and whether anything that goes into the bytecode differs
 * from it. A deployment built from uncommitted changes matches no commit, and nobody could rebuild it.
 */
export function buildSource(): { commit: string; clean: boolean } {
  try {
    const commit = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { encoding: "utf8" }).trim();
    const changed = execFileSync(
      "git",
      ["status", "--porcelain", "--", "src", "hardhat.config.ts", "package.json", "package-lock.json"],
      { encoding: "utf8" },
    ).trim();
    return { commit, clean: changed === "" };
  } catch {
    return { commit: "unknown (no git)", clean: false };
  }
}

/** The network Hardhat runs on, refused unless it is one of ours and its RPC serves that chain. */
export async function escrowNetwork(
  hardhatNetworkName: string,
  chainIdOfRpc: () => Promise<bigint>,
): Promise<EscrowNetwork> {
  const known = NETWORKS[hardhatNetworkName as NetworkName];
  if (!known) {
    throw new Error(`Network "${hardhatNetworkName}" is not one of ${Object.keys(NETWORKS).join(", ")}.`);
  }
  if (!process.env[known.rpcEnv]) {
    throw new Error(`${known.rpcEnv} is required.`);
  }
  const served = await chainIdOfRpc();
  if (served !== known.chainId) {
    throw new Error(`${known.rpcEnv} serves chain ${served}, not ${known.name} (${known.chainId}).`);
  }
  return known;
}
