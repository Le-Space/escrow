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
 * accept that for every way out of an escrow: a release, a refund, a mediator's decision either way and
 * the beneficiary's claim after the mediator's silence. Afterwards the ACL lets the creator, the
 * beneficiary and the escrow use the locked amount, and the auditor only where the lock named one, and
 * nobody else, the mediator included.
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

const STATUS = ["None", "Locked", "Released", "Refunded", "Contested"] as const;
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
  const [deployer, creator, beneficiary, auditor, mediator, stranger] = [
    await fresh(),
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
  log(`Creator ${creator.address}, beneficiary ${beneficiary.address} (fresh addresses)`);
  log(`Auditor ${auditor.address}, mediator ${mediator.address} (fresh addresses)`);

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
   * escrow's auditor, or nobody for the zero address, and `named mediator` with its period, or nobody.
   */
  async function lockBalance(
    ref: string,
    deadline: number,
    named: string,
    namedMediator: string = E.ZeroAddress,
    period: number = 0,
  ): Promise<Done> {
    const handle: string = await cusdc.confidentialBalanceOf(creator.address);
    const allowGas = await gasOf(signed(acl, creator).allow(handle, escrowAddress));
    const gas = await gasOf(
      escrow!
        .connect(creator)
        .lock(ref, beneficiary.address, handle, "0x", deadline, named, namedMediator, period),
    );
    const recorded = await escrow!.escrowOf(creator.address, ref);
    check(STATUS[Number(recorded.status)] === "Locked", `escrowOf says ${STATUS[Number(recorded.status)]}`);
    check(recorded.amount !== E.ZeroHash, "the escrow stored no amount handle");
    check(recorded.auditor === named, `escrowOf names ${recorded.auditor} as the auditor, not ${named}`);
    check(recorded.mediator === namedMediator, `escrowOf names ${recorded.mediator} as the mediator`);
    check(recorded.mediatorPeriod === BigInt(period), `escrowOf gives the mediator ${recorded.mediatorPeriod} s`);
    const readers: (readonly [string, string])[] = [
      ["escrow", escrowAddress],
      ["creator", creator.address],
      ["beneficiary", beneficiary.address],
    ];
    if (named !== E.ZeroAddress) readers.push(["auditor", named]);
    for (const [who, account] of readers) {
      check(await acl.isAllowed(recorded.amount, account), `the ACL does not let the ${who} use the locked amount`);
    }
    const strangers = [stranger.address, mediator.address];
    if (named === E.ZeroAddress) strangers.push(auditor.address);
    for (const account of strangers) {
      check(!(await acl.isAllowed(recorded.amount, account)), `the ACL lets ${account} use the locked amount`);
    }
    check((await cusdc.confidentialBalanceOf(escrowAddress)) !== E.ZeroHash, "the escrow holds no cUSDC balance");
    const allowed =
      named === E.ZeroAddress ? "escrow, creator and beneficiary" : "escrow, creator, beneficiary and auditor";
    const others = named === E.ZeroAddress ? "the auditor, the mediator nor a stranger" : "the mediator nor a stranger";
    return {
      gas,
      detail: [
        `ACL.allow(balance, escrow) ${allowGas.toLocaleString("en-US")} gas`,
        `amount handle ${recorded.amount}`,
        `the ACL lets the ${allowed} use it, not ${others}`,
      ],
    };
  }

  /** Expects `call` to revert with the escrow's error `expected`, without sending anything. */
  async function refused(call: () => Promise<unknown>, expected: string): Promise<Done> {
    try {
      await call();
    } catch (error) {
      const why = reason(error, escrow);
      check(why.startsWith(expected), `refused with ${why}, not ${expected}`);
      return { detail: why };
    }
    throw new Check(`went through instead of reverting with ${expected}`);
  }

  /** Sends a payout and checks that `to`'s balance handle changed and that `to` may use the new one. */
  async function paid(
    tx: () => Promise<ContractTransactionResponse>,
    ref: string,
    status: "Released" | "Refunded",
    to: HardhatEthersSigner,
  ): Promise<Done> {
    const before: string = await cusdc.confidentialBalanceOf(to.address);
    const gas = await gasOf(tx());
    const recorded = await escrow!.escrowOf(creator.address, ref);
    check(STATUS[Number(recorded.status)] === status, `escrowOf says ${STATUS[Number(recorded.status)]}`);
    const after: string = await cusdc.confidentialBalanceOf(to.address);
    check(after !== E.ZeroHash && after !== before, "the recipient's balance did not change");
    check(await acl.isAllowed(after, to.address), "the recipient may not use its balance");
    return { gas, detail: `recipient's balance handle ${after}` };
  }

  async function contest(ref: string): Promise<Done> {
    const gas = await gasOf(escrow!.connect(beneficiary).contest(creator.address, ref));
    const recorded = await escrow!.escrowOf(creator.address, ref);
    check(STATUS[Number(recorded.status)] === "Contested", `escrowOf says ${STATUS[Number(recorded.status)]}`);
    check(recorded.decideBy > 0n, "escrowOf gives no decideBy");
    return { gas, detail: `decideBy ${new Date(Number(recorded.decideBy) * 1000).toISOString()}` };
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

  // One approval for all the locks below, which come before any time passes on the fork.
  const operator = await step("setOperator(escrow, now + 1 h)", async () => {
    const gas = await gasOf(
      signed(cusdc, creator).setOperator(escrowAddress, (await time.latest()) + 3600),
    );
    check(await cusdc.isOperator(creator.address, escrowAddress), "isOperator is false");
    return { gas };
  });
  if (!operator) return;

  // 1. Released by the creator.
  const released = todoRef("fork-release");
  const locked = await step(
    "lock the balance without a proof, auditor named",
    async () => lockBalance(released, (await time.latest()) + 7 * DAY, auditor.address),
    escrow,
  );
  if (locked) {
    await step(
      "release to the beneficiary",
      () => paid(() => escrow!.connect(creator).release(released), released, "Released", beneficiary),
      escrow,
    );
  }

  // Every lock below ends one day out; the escrows with a mediator give it the shortest period, 7 days.
  const deadline = (await time.latest()) + DAY;
  const PERIOD = 7 * DAY;

  // 2. Refunded by the creator after the deadline.
  const refunded = todoRef("fork-refund");
  const lockedForRefund =
    (await step("wrap 50 more USDC", () => wrap(creator, usdc(50)))) &&
    (await step(
      "lock the balance without a proof, no auditor, 1 day",
      () => lockBalance(refunded, deadline, E.ZeroAddress),
      escrow,
    ));
  if (lockedForRefund) {
    await step(
      "refund before the deadline is refused",
      () => refused(() => escrow!.connect(creator).refund.staticCall(refunded), "DeadlineNotReached"),
      escrow,
    );
  }

  // 3. to 5. Contested, each with a mediator: decided for the beneficiary, decided for the creator, and left
  // undecided.
  const forBeneficiary = todoRef("fork-resolve-beneficiary");
  const forCreator = todoRef("fork-resolve-creator");
  const silent = todoRef("fork-mediator-silent");
  const contested = new Set<string>();
  for (const [ref, amount, label] of [
    [forBeneficiary, 30, "decided for the beneficiary"],
    [forCreator, 20, "decided for the creator"],
    [silent, 10, "left undecided"],
  ] as const) {
    const ok =
      (await step(`wrap ${amount} more USDC (${label})`, () => wrap(creator, usdc(amount)))) &&
      (await step(
        "lock the balance without a proof, mediator named, 1 day",
        () => lockBalance(ref, deadline, E.ZeroAddress, mediator.address, PERIOD),
        escrow,
      )) &&
      (await step("contest, by the beneficiary", () => contest(ref), escrow));
    if (ok) contested.add(ref);
  }

  if (contested.has(forBeneficiary)) {
    await step(
      "the mediator decides for the beneficiary",
      () =>
        paid(
          () => escrow!.connect(mediator).resolve(creator.address, forBeneficiary, true),
          forBeneficiary,
          "Released",
          beneficiary,
        ),
      escrow,
    );
  }

  // The deadline passes.
  await time.increaseTo(deadline + 1);
  if (lockedForRefund) {
    await step(
      "refund after the deadline",
      () => paid(() => escrow!.connect(creator).refund(refunded), refunded, "Refunded", creator),
      escrow,
    );
  }
  if (contested.has(forCreator)) {
    await step(
      "refund of a contested escrow is refused",
      () => refused(() => escrow!.connect(creator).refund.staticCall(forCreator), "EscrowContested"),
      escrow,
    );
    await step(
      "the mediator decides for the creator",
      () =>
        paid(
          () => escrow!.connect(mediator).resolve(creator.address, forCreator, false),
          forCreator,
          "Refunded",
          creator,
        ),
      escrow,
    );
  }

  // The mediator's period passes.
  if (contested.has(silent)) {
    const { decideBy } = await escrow.escrowOf(creator.address, silent);
    await step(
      "claim before the mediator's period is over is refused",
      () =>
        refused(
          () => escrow!.connect(beneficiary).claim.staticCall(creator.address, silent),
          "MediatorPeriodNotOver",
        ),
      escrow,
    );
    await time.increaseTo(decideBy + 1n);
    await step(
      "a decision after the mediator's period is refused",
      () =>
        refused(
          () => escrow!.connect(mediator).resolve.staticCall(creator.address, silent, false),
          "MediatorPeriodOver",
        ),
      escrow,
    );
    await step(
      "claim by the beneficiary after the mediator's silence",
      () => paid(() => escrow!.connect(beneficiary).claim(creator.address, silent), silent, "Released", beneficiary),
      escrow,
    );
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
