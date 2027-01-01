/**
 * Prepares a deployment of ConfidentialTodoEscrow that a Ledger signs, on Sepolia or Ethereum mainnet:
 *
 *   npm run deploy:prepare:mainnet      # or deploy:prepare:sepolia
 *
 * It signs nothing, sends nothing and needs no key. It checks what the deployment depends on, asks the
 * network what the deployment would cost now, writes the creation transaction's data to
 * cache/deploy/<network>.hex and prints the Foundry `cast` commands that send it from the Ledger, then
 * the commands that check and verify what arrived. README.md, "Deploy with a Ledger", walks through it.
 *
 * Put these in .env in the repository root (git ignores it) or export them in the shell, which wins:
 *
 *   MAINNET_RPC_URL=https://...        # or SEPOLIA_RPC_URL: the network's JSON-RPC endpoint
 *   DEPLOYER_ADDRESS=0x...             # the Ledger account that will send the deployment (public)
 *   DEPLOYER_LEDGER_PATH=m/44'/60'/0'/0/0   # optional: its derivation path; Ledger Live's first account
 *   ESCROW_TOKEN=0x...                 # optional: defaults to cUSDC on mainnet, cUSDTMock on Sepolia
 *
 * Gas is what eth_estimateGas answers at that moment. Mainnet changes its gas rules with Glamsterdam
 * (planned for 2027-01-26, not confirmed), which makes this deployment about 6.8 times as expensive in
 * gas, as on Sepolia since 2026-10-06. Prepare again right before sending.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { ContractFactory } from "ethers";
import { artifacts, ethers, network } from "hardhat";

import { addressFromEnv, buildSource, escrowNetwork } from "./networks";

const CONTRACT = "ConfidentialTodoEscrow";
// Ledger Live's first Ethereum account. Its account n is m/44'/60'/(n-1)'/0/0.
const DEFAULT_LEDGER_PATH = "m/44'/60'/0'/0/0";
const CONFIRMATIONS = 2;
// Above this, the estimate prices code at Glamsterdam's 1,530 gas a byte rather than the 200 before it.
const GLAMSTERDAM_GAS_PER_CODE_BYTE = 1_000;

/** Revert data, wherever the provider put it on the error. */
function revertData(error: unknown): string | undefined {
  type WithData = { data?: unknown; error?: WithData; info?: { error?: WithData } };
  const candidates = [error as WithData, (error as WithData)?.error, (error as WithData)?.info?.error];
  const data = candidates.map((candidate) => candidate?.data).find((value) => typeof value === "string");
  return typeof data === "string" && data.length >= 10 ? data : undefined;
}

const gwei = (wei: bigint) => `${ethers.formatUnits(wei, "gwei")} gwei`;
const eth = (wei: bigint) => `${ethers.formatEther(wei)} ETH`;

async function main() {
  const net = await escrowNetwork(network.name, async () => (await ethers.provider.getNetwork()).chainId);
  const deployer = addressFromEnv("DEPLOYER_ADDRESS");
  const ledgerPath = process.env.DEPLOYER_LEDGER_PATH?.trim() || DEFAULT_LEDGER_PATH;
  if (!/^m(\/\d+'?)+$/.test(ledgerPath)) {
    throw new Error(`DEPLOYER_LEDGER_PATH is not a derivation path: ${ledgerPath}`);
  }
  const token = addressFromEnv("ESCROW_TOKEN", net.token.address);
  const problems: string[] = [];

  const source = buildSource();
  if (!source.clean) {
    problems.push(
      `src/, hardhat.config.ts or the package files differ from commit ${source.commit}: ` +
        "commit them first, or the deployed code matches no commit.",
    );
  }

  if ((await ethers.provider.getCode(token)) === "0x") {
    throw new Error(`There is no contract at the token ${token}.`);
  }
  const tokenInfo = new ethers.Contract(
    token,
    [
      "function name() view returns (string)",
      "function symbol() view returns (string)",
      "function decimals() view returns (uint8)",
    ],
    ethers.provider,
  );
  const [tokenName, tokenSymbol, tokenDecimals] = await Promise.all([
    tokenInfo.name(),
    tokenInfo.symbol(),
    tokenInfo.decimals(),
  ]);
  if (token !== net.token.address) {
    problems.push(`ESCROW_TOKEN ${token} is not ${net.token.label} (${net.token.address}), this network's default.`);
  }

  const zamaCode = await Promise.all(
    Object.entries(net.zama).map(async ([role, address]) => [role, address, await ethers.provider.getCode(address)]),
  );
  for (const [role, address, code] of zamaCode) {
    if (code === "0x") problems.push(`Zama's ${role} at ${address} has no code on ${net.name}.`);
  }

  const artifact = await artifacts.readArtifact(CONTRACT);
  const factory = new ContractFactory(artifact.abi, artifact.bytecode);
  const { data } = await factory.getDeployTransaction(token);
  const codeBytes = (artifact.deployedBytecode.length - 2) / 2;

  // The constructor checks ERC-7984 support through ERC-165. Estimating the deployment runs that check
  // for free and names the failure before anything is signed.
  let gas: bigint;
  try {
    gas = await ethers.provider.estimateGas({ from: deployer, data });
  } catch (error) {
    const raw = revertData(error);
    const reason = raw ? factory.interface.parseError(raw) : null;
    throw new Error(`The deployment would revert${reason ? ` with ${reason.name}(${reason.args.join(", ")})` : ""}.`, {
      cause: error,
    });
  }

  const [balance, nonce, block, fees] = await Promise.all([
    ethers.provider.getBalance(deployer),
    ethers.provider.getTransactionCount(deployer, "latest"),
    ethers.provider.getBlock("latest"),
    ethers.provider.getFeeData(),
  ]);
  const baseFee = block?.baseFeePerGas ?? 0n;
  const tip = fees.maxPriorityFeePerGas ?? 0n;
  // The estimate is the gas limit the transaction needs; it uses less. On Sepolia on 2027-01-01 the
  // deployment used 9,943,746 of an estimated 12,028,598.
  const now = gas * (baseFee + tip);
  const atMost = gas * (2n * baseFee + tip);
  const rules =
    Number(gas) / codeBytes > GLAMSTERDAM_GAS_PER_CODE_BYTE
      ? "Glamsterdam's: new state at 1,530 gas a byte (EIP-8037)"
      : "those before Glamsterdam: 200 gas a byte of code";

  const file = path.join("cache", "deploy", `${net.name}.hex`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);

  console.log(`ConfidentialTodoEscrow deployment on ${net.name}: prepared, nothing signed or sent`);
  console.log(`network   ${net.name} (${net.chainId}), block ${block?.number}`);
  console.log(`fees      base fee ${gwei(baseFee)}, tip ${gwei(tip)}`);
  console.log(`token     ${token}, ${tokenName} (${tokenSymbol}), ${tokenDecimals} decimals`);
  console.log(`zama      ACL ${net.zama.acl}, coprocessor ${net.zama.coprocessor},`);
  console.log(`          KMS verifier ${net.zama.kmsVerifier}`);
  console.log(`deployer  ${deployer}, ${eth(balance)}, nonce ${nonce}`);
  console.log(`escrow    will be at ${ethers.getCreateAddress({ from: deployer, nonce })}, if the deployer sends`);
  console.log(`          nothing else first`);
  console.log(`source    commit ${source.commit}${source.clean ? "" : ", with changes"}`);
  console.log(`data      ${(data.length - 2) / 2} bytes, keccak256 ${ethers.keccak256(data)}`);
  console.log(`          the escrow's creation code and the token's address, written to ${file}`);
  console.log(`gas       ${gas.toLocaleString("en-US")} (eth_estimateGas: the limit; it uses less), under ${rules}`);
  console.log(`cost      at most ${eth(now)} at today's fees, ${eth(atMost)} if the base fee doubles`);
  if (balance < atMost) {
    problems.push(`The deployer holds ${eth(balance)}, less than the ${eth(atMost)} a doubled base fee would take.`);
  }

  if (problems.length > 0) {
    console.log("\nNot ready:");
    for (const problem of problems) console.log(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }

  const rpc = `"$${net.rpcEnv}"`;
  const ledger = `--ledger --mnemonic-derivation-path "${ledgerPath}"`;
  console.log(`
Ready. Send it from the Ledger, in a shell in this directory:

1. Unlock the Ledger and open its Ethereum app. A deployment needs "Blind signing" on in the app's
   settings, because the device cannot show what a contract's code does. Turn it off again after step 3.

2. Check that the Ledger holds the deployer. This must print ${deployer}:

   cast wallet address ${ledger}

3. Send. cast reads the endpoint from the shell: export ${net.rpcEnv} first if it is only in .env.

   cast send ${ledger} \\
     --rpc-url ${rpc} --chain ${net.chainId} --confirmations ${CONFIRMATIONS} \\
     --create "$(cat ${file})"

   Confirm on the Ledger only a transaction that sends no ETH, with fees near the cost above. It cannot
   show the code, so step 4 compares what arrived with this build.

4. With the contractAddress and transactionHash that cast prints:

   ESCROW_ADDRESS=0x... ESCROW_DEPLOY_TX=0x... npm run check:${net.name}
   ESCROW_ADDRESS=0x... ESCROW_DEPLOY_TX=0x... npm run verify:sourcify:${net.name}
   ESCROW_ADDRESS=0x... npm run verify:etherscan:${net.name}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
