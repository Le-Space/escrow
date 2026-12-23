/**
 * Runs ConfidentialTodoEscrow against the cUSDC deployed on Ethereum mainnet, on a local copy of
 * mainnet (a fork):
 *
 *   MAINNET_RPC_URL=https://... npm run fork:mainnet
 *
 * It needs no key and sends nothing to mainnet. Hardhat reads the state it needs from MAINNET_RPC_URL,
 * which must serve state at the fork block, and runs every transaction in memory. MAINNET_FORK_BLOCK
 * pins the block; without it the run forks the latest one. The npm script compiles first and then runs
 * with `--no-compile`: the FHEVM plugin's compile hooks expect chain id 31337 and refuse the fork's 1.
 *
 * What it shows: the escrow, compiled as it would be deployed, moves cUSDC through the token's transfers
 * that take an input proof, with an empty proof, and the token and Zama's ACL as deployed on mainnet
 * accept that for a lock, a release and a refund. Afterwards the ACL lets the creator, the beneficiary
 * and the escrow use the locked amount, and the auditor only where the lock named one, and nobody else.
 *
 * What it cannot show: amounts. Zama's coprocessors compute the ciphertexts and its KMS decrypts them,
 * off chain, and a fork has neither, so every amount here is a handle nobody can read. The Hardhat tests
 * check the amounts in FHEVM mock mode, against OpenZeppelin's ERC-7984 0.5.3 and 0.6.0-rc.0. Nor can
 * it lock a freshly encrypted amount: an input proof comes from Zama's relayer. It locks the creator's
 * whole balance instead, as an existing handle without a proof.
 */
import { time } from "@nomicfoundation/hardhat-network-helpers";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { Contract, Interface, type ContractTransactionResponse, ethers as E } from "ethers";
import { ethers, network } from "hardhat";

import type { ConfidentialTodoEscrow } from "../types";

// Ethereum mainnet. cUSDC and its registry: docs.zama.org; checked on chain on 2026-12-21 and 2026-12-23.
const CUSDC = "0xe978F22157048E5DB8E5d07971376e86671672B2";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
// FiatTokenV2_2 keeps balances in `balanceAndBlacklistStates`, storage slot 9; the top bit marks a blacklisted
// account, so any balance below 2^255 is a plain balance.
const USDC_BALANCES_SLOT = 9n;
// Zama's host contracts on mainnet, as @fhevm/solidity 0.11.1 (ZamaConfig.sol) gives them for chain id 1.
const ACL = "0xcA2E8f1F656CD25C01F05d0b243Ab1ecd4a8ffb6";
const EIP1967_IMPLEMENTATION = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const STATUS = ["None", "Locked", "Released", "Refunded"] as const;
const DAY = 24 * 60 * 60;
const usdc = (whole: number) => BigInt(whole) * 1_000_000n;

const cusdcAbi = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function underlying() view returns (address)",
  "function rate() view returns (uint256)",
  "function wrap(address to, uint256 amount)",
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
  "error ERC7984UnauthorizedSpender(address holder, address spender)",
  "error ERC7984UnauthorizedUseOfEncryptedAmount(bytes32 amount, address user)",
];
const usdcAbi = [
  "function balanceOf(address account) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
];
const aclAbi = [
  "function allow(bytes32 handle, address account)",
  "function isAllowed(bytes32 handle, address account) view returns (bool)",
  "error SenderNotAllowed(address sender)",
  "error SenderDenied(address sender)",
  "error ACLNotAllowed(bytes32 handle, address account)",
];

// ----- Output -------------------------------------------------------------------------------------------

type Row = { step: string; outcome: "ok" | "FAIL" | "skip"; gas?: bigint };
const rows: Row[] = [];

/** Everything printed goes through here, so the RPC URL, which may carry a key, never reaches the log. */
function log(line = "") {
  const url = process.env.MAINNET_RPC_URL;
  console.log(url && url.length >= 8 ? line.split(url).join("[MAINNET_RPC_URL]") : line);
}

const errors = new Interface([
  ...cusdcAbi.filter((item) => item.startsWith("error")),
  ...aclAbi.filter((item) => item.startsWith("error")),
  "error SenderNotAllowedToUseHandle(bytes32 handle, address sender)",
  "error HCUTransactionLimitExceeded()",
  "error HCUTransactionDepthLimitExceeded()",
]);

/** A revert as its custom error, from the escrow's own errors or the token's and Zama's. */
function reason(error: unknown, escrow?: ConfidentialTodoEscrow): string {
  const data = (error as { data?: string })?.data ?? (error as { error?: { data?: string } })?.error?.data;
  if (typeof data === "string" && data.length >= 10) {
    for (const iface of [escrow?.interface, errors]) {
      const parsed = iface?.parseError(data);
      if (parsed) return `${parsed.name}(${parsed.args.map(String).join(", ")})`;
    }
  }
  const short = (error as { shortMessage?: string })?.shortMessage;
  return short ?? (error instanceof Error ? error.message : String(error));
}

class Check extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Check(message);
}

type Done = { gas?: bigint; detail?: string | string[] };

/** Runs one step, logs it and records it for the table. Returns false when it failed. */
async function step(name: string, body: () => Promise<Done | void>, escrow?: ConfidentialTodoEscrow) {
  log(`\n${name}`);
  try {
    const { gas, detail } = (await body()) ?? {};
    rows.push({ step: name, outcome: "ok", gas });
    const lines = detail === undefined ? [] : Array.isArray(detail) ? detail : [detail];
    log(`  ok${gas === undefined ? "" : `, ${gas.toLocaleString("en-US")} gas`}`);
    for (const line of lines) log(`    ${line}`);
    return true;
  } catch (error) {
    rows.push({ step: name, outcome: "FAIL" });
    log(`  FAILED: ${error instanceof Check ? error.message : reason(error, escrow)}`);
    return false;
  }
}

function skip(name: string, why: string) {
  rows.push({ step: name, outcome: "skip" });
  log(`\n${name}\n  skipped: ${why}`);
}

/** A contract built from a human-readable ABI, with `signer` sending its transactions. */
function signed(contract: Contract, signer: HardhatEthersSigner): Contract {
  return contract.connect(signer) as Contract;
}

async function gasOf(tx: Promise<ContractTransactionResponse>): Promise<bigint> {
  const receipt = await (await tx).wait();
  check(receipt && receipt.status === 1, "transaction failed");
  return receipt.gasUsed;
}

// ----- Run ----------------------------------------------------------------------------------------------

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  if (network.name !== "hardhat" || chainId !== 1n) {
    throw new Error("Run this through `npm run fork:mainnet`: it needs the in-process network as a copy of mainnet.");
  }
  // Every account is a fresh address the fork impersonates, so nothing is signed and no account brings state from
  // mainnet. Hardhat's well-known test accounts have public keys: anyone can send them tokens on mainnet, and a
  // fork inherits what they hold.
  const fresh = async () => {
    const address = E.getAddress(E.hexlify(E.randomBytes(20)));
    await network.provider.send("hardhat_setBalance", [address, E.toBeHex(E.parseEther("10"))]);
    return ethers.getImpersonatedSigner(address);
  };
  const [deployer, creator, beneficiary, auditor, stranger] = [
    await fresh(),
    await fresh(),
    await fresh(),
    await fresh(),
    await fresh(),
  ];
  const cusdc = new Contract(CUSDC, cusdcAbi, ethers.provider);
  const usdcToken = new Contract(USDC, usdcAbi, ethers.provider);
  const acl = new Contract(ACL, aclAbi, ethers.provider);
  let escrow: ConfidentialTodoEscrow | undefined;
  let escrowAddress = "";

  const block = await ethers.provider.getBlock("latest");
  log(`Fork of Ethereum mainnet at block ${block?.number}, ${new Date(Number(block?.timestamp) * 1000).toISOString()}`);
  log(`Creator ${creator.address}, beneficiary ${beneficiary.address}, auditor ${auditor.address} (fresh addresses)`);

  const ready = await step("cUSDC and Zama's ACL on the fork", async () => {
    const implementation = E.getAddress(
      E.dataSlice(await ethers.provider.getStorage(CUSDC, EIP1967_IMPLEMENTATION), 12),
    );
    const [name, symbol, decimals, underlying, rate] = await Promise.all([
      cusdc.name(),
      cusdc.symbol(),
      cusdc.decimals(),
      cusdc.underlying(),
      cusdc.rate(),
    ]);
    const size = async (address: string) => (await ethers.provider.getCode(address)).length / 2 - 1;
    check(underlying === USDC, `cUSDC wraps ${underlying}, not USDC`);
    check((await size(ACL)) > 0, `no code at Zama's ACL ${ACL}`);
    return {
      detail: [
        `${name} (${symbol}), ${decimals} decimals, rate ${rate}, wraps USDC`,
        `proxy ${CUSDC}, implementation ${implementation} (${await size(implementation)} bytes)`,
        `ACL ${ACL} (${await size(ACL)} bytes)`,
      ],
    };
  });
  if (!ready) return;

  /** Gives `holder` USDC by writing its balance into the fork's state: nobody's real USDC moves. */
  async function fund(holder: HardhatEthersSigner, amount: bigint) {
    const slot = E.keccak256(
      E.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [holder.address, USDC_BALANCES_SLOT]),
    );
    const before: bigint = await usdcToken.balanceOf(holder.address);
    await network.provider.send("hardhat_setStorageAt", [USDC, slot, E.toBeHex(before + amount, 32)]);
    check(
      (await usdcToken.balanceOf(holder.address)) === before + amount,
      "USDC's balance slot is not where it was expected",
    );
  }

  async function wrap(holder: HardhatEthersSigner, amount: bigint): Promise<Done> {
    await fund(holder, amount);
    const approve = await gasOf(signed(usdcToken, holder).approve(CUSDC, amount));
    const wrapped = await gasOf(signed(cusdc, holder).wrap(holder.address, amount));
    const handle: string = await cusdc.confidentialBalanceOf(holder.address);
    check(handle !== E.ZeroHash, "the wrap left no balance handle");
    return { gas: wrapped, detail: [`approve ${approve.toLocaleString("en-US")} gas`, `balance handle ${handle}`] };
  }

  /**
   * Locks the creator's whole cUSDC balance as an existing handle, without a proof, naming `named` as the
   * escrow's auditor, or nobody for the zero address.
   */
  async function lockBalance(ref: string, deadline: number, named: string): Promise<Done> {
    const handle: string = await cusdc.confidentialBalanceOf(creator.address);
    const allowGas = await gasOf(signed(acl, creator).allow(handle, escrowAddress));
    const gas = await gasOf(escrow!.connect(creator).lock(ref, beneficiary.address, handle, "0x", deadline, named));
    const { status, amount, auditor: recorded } = await escrow!.escrowOf(creator.address, ref);
    check(STATUS[Number(status)] === "Locked", `escrowOf says ${STATUS[Number(status)]}`);
    check(amount !== E.ZeroHash, "the escrow stored no amount handle");
    check(recorded === named, `escrowOf names ${recorded} as the auditor, not ${named}`);
    const readers: (readonly [string, string])[] = [
      ["escrow", escrowAddress],
      ["creator", creator.address],
      ["beneficiary", beneficiary.address],
    ];
    if (named !== E.ZeroAddress) readers.push(["auditor", named]);
    for (const [who, account] of readers) {
      check(await acl.isAllowed(amount, account), `the ACL does not let the ${who} use the locked amount`);
    }
    const strangers = named === E.ZeroAddress ? [stranger.address, auditor.address] : [stranger.address];
    for (const account of strangers) {
      check(!(await acl.isAllowed(amount, account)), `the ACL lets ${account} use the locked amount`);
    }
    check((await cusdc.confidentialBalanceOf(escrowAddress)) !== E.ZeroHash, "the escrow holds no cUSDC balance");
    return {
      gas,
      detail: [
        `ACL.allow(balance, escrow) ${allowGas.toLocaleString("en-US")} gas`,
        `amount handle ${amount}`,
        named === E.ZeroAddress
          ? "the ACL lets the escrow, creator and beneficiary use it, not the other lock's auditor nor a stranger"
          : "the ACL lets the escrow, creator, beneficiary and auditor use it, and not a stranger",
      ],
    };
  }

  const todoRef = (label: string) =>
    E.keccak256(E.AbiCoder.defaultAbiCoder().encode(["string", "bytes32"], [label, E.hexlify(E.randomBytes(32))]));

  if (!(await step("wrap 100 USDC into cUSDC", () => wrap(creator, usdc(100))))) return;

  const deployed = await step("deploy the escrow for cUSDC", async () => {
    const factory = await ethers.getContractFactory("ConfidentialTodoEscrow", deployer);
    escrow = (await factory.deploy(CUSDC)) as unknown as ConfidentialTodoEscrow;
    const receipt = await escrow.deploymentTransaction()!.wait();
    escrowAddress = await escrow.getAddress();
    const protocol = await (escrow as unknown as Contract).confidentialProtocolId?.().catch(() => undefined);
    return { gas: receipt!.gasUsed, detail: [`escrow ${escrowAddress}`, `confidentialProtocolId ${protocol ?? "?"}`] };
  });
  if (!deployed || !escrow) return;

  const operator = await step("setOperator(escrow, now + 1 h)", async () => {
    const gas = await gasOf(
      signed(cusdc, creator).setOperator(escrowAddress, (await time.latest()) + 3600),
    );
    check(await cusdc.isOperator(creator.address, escrowAddress), "isOperator is false");
    return { gas };
  });
  if (!operator) return;

  const released = todoRef("fork-release");
  const locked = await step(
    "lock the balance without a proof, auditor named",
    async () => lockBalance(released, (await time.latest()) + 7 * DAY, auditor.address),
    escrow,
  );
  if (locked) {
    await step(
      "release to the beneficiary",
      async () => {
        const before: string = await cusdc.confidentialBalanceOf(escrowAddress);
        const gas = await gasOf(escrow!.connect(creator).release(released));
        const { status } = await escrow!.escrowOf(creator.address, released);
        check(STATUS[Number(status)] === "Released", `escrowOf says ${STATUS[Number(status)]}`);
        const received: string = await cusdc.confidentialBalanceOf(beneficiary.address);
        check(received !== E.ZeroHash, "the beneficiary has no cUSDC balance");
        check(await acl.isAllowed(received, beneficiary.address), "the beneficiary may not use its balance");
        check((await cusdc.confidentialBalanceOf(escrowAddress)) !== before, "the escrow's balance did not change");
        return { gas, detail: `beneficiary's balance handle ${received}` };
      },
      escrow,
    );
  }

  if (await step("wrap 50 more USDC", () => wrap(creator, usdc(50)))) {
    const refunded = todoRef("fork-refund");
    let deadline = 0;
    const lockedAgain = await step(
      "lock the balance without a proof, no auditor, 1 day",
      async () => {
        deadline = (await time.latest()) + DAY;
        return lockBalance(refunded, deadline, E.ZeroAddress);
      },
      escrow,
    );
    if (lockedAgain) {
      await step(
        "refund before the deadline is refused",
        async () => {
          try {
            await escrow!.connect(creator).refund.staticCall(refunded);
          } catch (error) {
            const why = reason(error, escrow);
            check(why.startsWith("DeadlineNotReached"), `refused with ${why}`);
            return { detail: why };
          }
          throw new Check("the refund went through before the deadline");
        },
        escrow,
      );
      await step(
        "refund after the deadline",
        async () => {
          await time.increaseTo(deadline + 1);
          const before: string = await cusdc.confidentialBalanceOf(creator.address);
          const gas = await gasOf(escrow!.connect(creator).refund(refunded));
          const { status } = await escrow!.escrowOf(creator.address, refunded);
          check(STATUS[Number(status)] === "Refunded", `escrowOf says ${STATUS[Number(status)]}`);
          const after: string = await cusdc.confidentialBalanceOf(creator.address);
          check(after !== before, "the creator's balance did not change");
          check(await acl.isAllowed(after, creator.address), "the creator may not use its balance");
          return { gas };
        },
        escrow,
      );
    }
  }

  skip("lock a freshly encrypted amount", "an input proof comes from Zama's relayer, which a fork does not have");
}

main()
  .catch((error) => {
    log(`\nThe run stopped: ${reason(error)}`);
    rows.push({ step: "run", outcome: "FAIL" });
  })
  .finally(() => {
    log("\nstep                                                      result         gas");
    for (const { step, outcome, gas } of rows) {
      const used = gas === undefined ? "" : gas.toLocaleString("en-US").padStart(11);
      log(`${step.padEnd(56)}  ${outcome.padEnd(6)} ${used}`);
    }
    const failed = rows.filter((row) => row.outcome === "FAIL").length;
    const ok = rows.filter((row) => row.outcome === "ok").length;
    log(failed ? `\nfailed: ${failed} of ${rows.length} steps` : `\npassed: ${ok} steps ok`);
    log("Amounts are not checked here: a fork has no coprocessor and no KMS (see the top of this file).");
    process.exitCode = failed ? 1 : 0;
  });
