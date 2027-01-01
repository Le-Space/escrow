/**
 * Checks a deployed ConfidentialTodoEscrow against this directory's build, on Sepolia or Ethereum mainnet:
 *
 *   ESCROW_ADDRESS=0x... ESCROW_DEPLOY_TX=0x... npm run check:mainnet     # or check:sepolia
 *
 * It only reads. ESCROW_DEPLOY_TX is optional but worth giving: without it the creation code is not
 * compared. ESCROW_TOKEN names the token when it is not the network's default. Compile the commit that
 * was deployed; the check says which commit it compares with.
 *
 * What it checks:
 * - the runtime code matches the build outside the immutable slots, which hold the token;
 * - the deployment transaction, if given, succeeded, created this address, moved no ETH, and its input
 *   is the build's creation code followed by the token's address;
 * - `token()` is the expected token, `confidentialProtocolId()` is Zama's id for this network, and the
 *   Zama config the escrow stored (ACL, coprocessor, KMS verifier) is the one for this network;
 * - the mediator's period is bounded to 7 to 90 days.
 *
 * It prints the rows for "Record the deployment" in README.md and ends with exit code 1 if a check failed.
 */
import { AbiCoder, getAddress } from "ethers";
import { artifacts, ethers, network } from "hardhat";

import { addressFromEnv, buildSource, escrowNetwork, ZAMA_CONFIG_SLOT } from "./networks";

const SOURCE = "src/ConfidentialTodoEscrow.sol";
const NAME = "ConfidentialTodoEscrow";
const DAY = 24 * 60 * 60;

type Check = { name: string; ok: boolean; detail: string };

async function main() {
  const net = await escrowNetwork(network.name, async () => (await ethers.provider.getNetwork()).chainId);
  const address = addressFromEnv("ESCROW_ADDRESS");
  const expectedToken = addressFromEnv("ESCROW_TOKEN", net.token.address);
  const txHash = process.env.ESCROW_DEPLOY_TX?.trim();
  if (txHash && !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error(`ESCROW_DEPLOY_TX is not a transaction hash: ${txHash}`);
  }
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  const source = buildSource();
  const artifact = await artifacts.readArtifact(NAME);
  const buildInfo = await artifacts.getBuildInfo(`${SOURCE}:${NAME}`);
  if (!buildInfo) {
    throw new Error(`No build info for ${NAME}. Run: npx hardhat compile`);
  }
  const evm = buildInfo.output.contracts[SOURCE][NAME].evm;
  const immutables = Object.values(evm.deployedBytecode.immutableReferences ?? {}).flat();

  const code = await ethers.provider.getCode(address);
  if (code === "0x") {
    throw new Error(`There is no contract at ${address} on ${net.name}.`);
  }
  const onChain = Buffer.from(code.slice(2), "hex");
  const built = Buffer.from(artifact.deployedBytecode.slice(2), "hex");
  const sameLength = onChain.length === built.length;
  if (sameLength) {
    for (const { start, length } of immutables) {
      onChain.fill(0, start, start + length);
      built.fill(0, start, start + length);
    }
  }
  check(
    "runtime code",
    sameLength && onChain.equals(built),
    `${onChain.length} bytes on chain, ${built.length} built (solc ${buildInfo.solcVersion}); compared outside ` +
      `${immutables.length} immutable slots`,
  );

  const escrow = new ethers.Contract(
    address,
    [
      "function token() view returns (address)",
      "function confidentialProtocolId() view returns (uint256)",
      "function MIN_MEDIATOR_PERIOD() view returns (uint32)",
      "function MAX_MEDIATOR_PERIOD() view returns (uint32)",
    ],
    ethers.provider,
  );
  // A getter the deployed code does not have reverts; that fails its check instead of the run.
  const read = async <T>(call: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await call();
    } catch {
      return undefined;
    }
  };
  const tokenRead = await read(() => escrow.token());
  const token = tokenRead ? getAddress(tokenRead) : undefined;
  check(
    "token()",
    token === expectedToken,
    token ? `${token}${token === net.token.address ? ` (${net.token.label})` : ""}` : "reverted",
  );
  const protocolId = await read<bigint>(() => escrow.confidentialProtocolId());
  check(
    "confidentialProtocolId()",
    protocolId === net.protocolId,
    protocolId === undefined ? "reverted" : `${protocolId}; Zama's id for ${net.name} is ${net.protocolId}`,
  );

  const roles = ["acl", "coprocessor", "kmsVerifier"] as const;
  const stored = await Promise.all(
    roles.map(async (role, i) =>
      getAddress(`0x${(await ethers.provider.getStorage(address, ZAMA_CONFIG_SLOT + BigInt(i))).slice(-40)}`),
    ),
  );
  check(
    "Zama config",
    roles.every((role, i) => stored[i] === net.zama[role]),
    roles.map((role, i) => `${role} ${stored[i]}`).join(", "),
  );

  const minPeriod = await read(() => escrow.MIN_MEDIATOR_PERIOD());
  const maxPeriod = await read(() => escrow.MAX_MEDIATOR_PERIOD());
  check(
    "mediator period",
    Number(minPeriod) === 7 * DAY && Number(maxPeriod) === 90 * DAY,
    minPeriod === undefined || maxPeriod === undefined
      ? "reverted: no mediator in this code"
      : `${Number(minPeriod) / DAY} to ${Number(maxPeriod) / DAY} days`,
  );

  let deployedRow = "";
  if (txHash) {
    const [tx, receipt] = await Promise.all([
      ethers.provider.getTransaction(txHash),
      ethers.provider.getTransactionReceipt(txHash),
    ]);
    if (!tx || !receipt) {
      check(
        "deployment transaction",
        false,
        `${net.rpcEnv} does not know ${txHash}; an endpoint that prunes old transactions forgets them`,
      );
    } else {
      const input = artifact.bytecode + AbiCoder.defaultAbiCoder().encode(["address"], [expectedToken]).slice(2);
      const created = receipt.contractAddress ? getAddress(receipt.contractAddress) : null;
      check(
        "deployment transaction",
        receipt.status === 1 && tx.to === null && created === address && tx.value === 0n,
        `block ${receipt.blockNumber}, from ${tx.from}, status ${receipt.status}, created ${created}, ` +
          `${ethers.formatEther(tx.value)} ETH`,
      );
      const sameInput = tx.data.toLowerCase() === input.toLowerCase();
      check(
        "creation code",
        sameInput,
        `the input ${sameInput ? "is" : "is not"} the build's creation code followed by the token's address`,
      );
      const block = await ethers.provider.getBlock(receipt.blockNumber);
      const date = block ? new Date(block.timestamp * 1000).toISOString().slice(0, 10) : "?";
      const fee = ethers.formatEther(receipt.gasUsed * receipt.gasPrice);
      deployedRow =
        `| Deployed | ${date}, block ${receipt.blockNumber}, [transaction](${net.explorer}/tx/${txHash}), ` +
        `${receipt.gasUsed.toLocaleString("en-US")} gas (${fee} ETH); its code is the build of commit ` +
        `\`${source.commit}\`${source.clean ? "" : " with uncommitted changes"} |`;
    }
  }

  console.log(`ConfidentialTodoEscrow at ${address} on ${net.name}, against the build of commit ${source.commit}` +
    `${source.clean ? "" : " with changes"}`);
  for (const { name, ok, detail } of checks) {
    console.log(`${ok ? "ok    " : "FAILED"}  ${name.padEnd(24)} ${detail}`);
  }
  if (!txHash) {
    console.log("skipped creation code: give ESCROW_DEPLOY_TX to compare it");
  }

  const failed = checks.filter((c) => !c.ok).length;
  if (failed > 0) {
    console.log(`\nfailed: ${failed} of ${checks.length} checks`);
    process.exitCode = 1;
    return;
  }
  console.log(`\npassed: ${checks.length} checks. For "Record the deployment" in README.md:\n`);
  console.log(`| Escrow | [\`${address}\`](${net.explorer}/address/${address}) |`);
  if (deployedRow) console.log(deployedRow);
  console.log(`| Token | ${token === net.token.address ? `${net.token.label} ` : ""}\`${expectedToken}\` |`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
