/**
 * Smoke-tests ConfidentialTodoEscrow on Sepolia against Zama's live relayer and KMS.
 *
 *   npm run smoke:sepolia:dry   # needs no key: signs nothing, sends nothing
 *   npm run smoke:sepolia       # full run: DEPLOYER_PRIVATE_KEY locks and releases cUSDTMock and pays the gas
 *
 * Read from .env in the repository root (git ignores it; see .env.example) or the shell, which wins:
 *
 *   SEPOLIA_RPC_URL=https://...  # required, never printed
 *   DEPLOYER_PRIVATE_KEY=0x...   # full run only: the creator. The dry run never reads it.
 *   ESCROW_ADDRESS=0x...         # optional: a deployment other than DEFAULT_ESCROW, the one of 2027-01-01
 *   SMOKE_AMOUNT=1               # optional, in cUSDTMock with up to 6 decimals, default 1
 *   SMOKE_REFUND=1               # optional, full run: also lock with a 90 s deadline and refund
 *   SMOKE_DISPUTE=1              # optional, full run: also two disputes, decided each way, and one left open
 *   SMOKE_CLAIM=0x...            # optional, full run: only the claim on the dispute left open, 7 days later
 *   SMOKE_DEBUG=1                # optional: SDK diagnostics, and @fhevm/sdk's own trace of each relayer request
 *
 * The dry run checks the chain, the escrow and its token, encrypts SMOKE_AMOUNT for (escrow, a random
 * address) through the relayer, simulates the lock that input makes (eth_call), public-decrypts an amount
 * cUSDTMock published for decryption, and prints the plan of the full run.
 *
 * The locks of the basic run name no auditor and no mediator (the zero address), the default planned for the
 * app's lock form; escrowOf must say so. SMOKE_DISPUTE=1 adds three locks with a mediator and 7 days for it
 * to decide. The beneficiary contests the first two, and the mediator decides one for the beneficiary and one
 * for the creator. The third pays the creator itself, under a mediator that is a random address nobody holds
 * the key to: the creator contests it, the mediator stays silent, and SMOKE_CLAIM=<todoRef> claims it in a
 * second run once the 7 days are over, with DEPLOYER_PRIVATE_KEY alone. The refusals (a refund while
 * contested, a claim too early, a decision too late) are left to the Hardhat tests and the mainnet fork run.
 *
 * The full run's beneficiary is a wallet made in memory for the run. Without SMOKE_DISPUTE it only signs
 * decryption requests, so it needs no ETH. With it, the beneficiary contests and a mediator made in memory
 * decides, so the creator first sends each of them a little ETH for the gas. Their keys are never printed
 * and are gone when the run ends, with what they received and the ETH they did not spend.
 *
 * Every relayer call (encrypt, decrypt) gets 3 attempts, 10 s and 30 s apart, and every failure is logged
 * with the SDK's own message: that is the part of Sepolia that has been flaky. Transactions are not
 * retried. The run exits with 1 if any step failed.
 *
 * Expects the escrow's token to be Zama's cUSDTMock: ConfidentialWrapper (verified on Sourcify) behind an
 * ERC-1967 proxy, over USDTMock (verified on Blockscout).
 */
import { readFileSync } from "node:fs";
import { dirname } from "node:path";

import { createConfig, MemoryStorage, ZamaSDK, type GenericLogger } from "@zama-fhe/sdk";
import { sepolia as sepoliaFhe } from "@zama-fhe/sdk/chains";
import { EthersProvider, EthersSigner } from "@zama-fhe/sdk/ethers";
import { node as nodeRelayer } from "@zama-fhe/sdk/node";
import {
  AbiCoder,
  Contract,
  formatEther,
  formatUnits,
  getAddress,
  hexlify,
  Interface,
  isAddress,
  JsonRpcProvider,
  keccak256,
  parseUnits,
  randomBytes,
  Wallet,
  ZeroAddress,
  ZeroHash,
  type BaseWallet,
  type ErrorDescription,
  type Signer,
  type TransactionReceipt,
  type TransactionResponse,
} from "ethers";
import { network } from "hardhat";

import { ConfidentialTodoEscrow__factory, type ConfidentialTodoEscrow } from "../types";

// The deployment of 2027-01-01 recorded in README.md. The one of 2026-09-16
// (0x6Ee3Fa9d3aEdaAD189F5DeA9d859605c9D743429) runs the earlier source, whose `lock` takes neither an auditor
// nor a mediator, so this script cannot drive it.
const DEFAULT_ESCROW = "0xe0B14C4C88AE91f7c095123b2f236Aa78962DECC";
const SEPOLIA_CHAIN_ID = 11155111n;
// ZamaConfig's confidential protocol id for Zama's testnet.
const ZAMA_TESTNET_PROTOCOL_ID = 10001n;
const ETHERSCAN_TX = "https://sepolia.etherscan.io/tx/";

const RELAYER_ATTEMPTS = 3;
const RELAYER_BACKOFF_MS = [10_000, 30_000];
// Bounds one relayer request inside the SDK, whose default is an hour.
const RELAYER_REQUEST_TIMEOUT_MS = 120_000;
// Bounds a whole attempt, including the SDK's start-up (FHE key download, WASM), which the SDK does not bound.
const RELAYER_ATTEMPT_TIMEOUT_MS = 240_000;

// Blocks to wait before decrypting what a transaction produced. The relayer checks the ACL against its own
// view of the chain; in the incident of 2026-08-31 part of it read stale RPC data and fresh handles failed.
const CONFIRMATIONS_BEFORE_DECRYPT = 2;
const TX_TIMEOUT_MS = 10 * 60_000;
// A read that sends nothing is asked again after a failure: on 2027-01-02 the RPC left the latest block
// unanswered for 5 s once, and the lock waiting for its timestamp was never sent.
const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 2_000;

const OPERATOR_SECONDS = 60 * 60;
// SMOKE_DISPUTE adds three locks and their steps, which the operator approval must outlast.
const DISPUTE_OPERATOR_SECONDS = 2 * 60 * 60;
const LOCK_SECONDS = 24 * 60 * 60;
const REFUND_LOCK_SECONDS = 90;
const REFUND_WAIT_LIMIT_MS = 5 * 60_000;
// The shortest period the escrow accepts (MIN_MEDIATOR_PERIOD), so that the claim can follow soonest.
const MEDIATOR_PERIOD = 7 * 24 * 60 * 60;
// The ETH the creator sends the beneficiary and the mediator covers their planned gas this many times at the
// maxFeePerGas of the moment: the node refuses a transaction whose sender cannot pay its gas limit at its fee cap.
const DISPUTE_FUNDING_MARGIN = 3n;
// More than any euint64 balance can hold, so the lock must move an encrypted 0.
const MAX_UINT64 = 2n ** 64n - 1n;
// What the creator locks in the most steps of one run: the basic lock, the refund and three dispute locks.
const MAX_LOCKS = 5n;

// Where the dry run looks for an amount cUSDTMock made publicly decryptable (an unwrap request).
const UNWRAP_SEARCH_BLOCKS = 5_000;
const UNWRAP_SEARCH_CHUNK = 500;
const UNWRAP_MIN_AGE_BLOCKS = 20;

// Gas per transaction, for the plan and the balance check; the run prints what it paid. As mined on Sepolia in
// the runs of 2027-01-01 and 2027-01-02, under the gas rules Sepolia runs since Glamsterdam (EIP-8037), rounded
// up. The first lock of a fresh deployment also creates the escrow's balance in the token, and a lock with a
// mediator fills one more slot of the escrow (1,780,477 and 1,784,698); other locks take ~110 k less.
const GAS = {
  mint: 141_000n,
  approve: 129_000n,
  wrap: 818_000n,
  setOperator: 134_000n,
  lock: 1_785_000n,
  release: 1_147_000n,
  refund: 1_039_000n,
  // The dispute run of 2027-01-02: a contest 46,123, a decision paying into a balance that exists 1,045,798.
  contest: 47_000n,
  resolve: 1_046_000n,
  // Not measured yet: a claim pays out as a decision does.
  claim: 1_046_000n,
  // ETH sent to an address that holds nothing yet, which creates its account: 204,600 on 2027-01-02.
  fund: 205_000n,
};

// ConfidentialTodoEscrow.Status
const STATUS = ["None", "Locked", "Released", "Refunded", "Contested"] as const;
type StatusName = (typeof STATUS)[number];

// cUSDTMock is an ERC-1967 proxy. Its implementation, ConfidentialWrapper at
// 0xAe37b998d453E1FaBE85DD46cf04295ca4A3af04, is verified on Sourcify (exact match); these are the
// signatures that source declares, for what this script calls or decodes.
const TOKEN_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function rate() view returns (uint256)",
  "function underlying() view returns (address)",
  "function paused() view returns (bool)",
  "function observers() view returns (address[])",
  "function isBlocked(address user) view returns (bool)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function setOperator(address operator, uint48 until)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
  "function wrap(address to, uint256 amount) returns (bytes32)",
  "event UnwrapRequested(address indexed receiver, bytes32 indexed unwrapRequestId, bytes32 amount)",
  "error ERC7984UnauthorizedSpender(address holder, address spender)",
  "error ERC7984TotalSupplyOverflow()",
  "error EnforcedPause()",
  "error WrapperBlockedAddress(address user)",
  "error UnderlyingDenyListedAddress(address user)",
];

// USDTMock, verified on Blockscout: OpenZeppelin's ERC20 with 6 decimals, a mint anyone may call for up to
// MAX_MINT_AMOUNT_TOKENS whole tokens at a time, and USDT's approve rule: a non-zero allowance goes to 0 first.
const UNDERLYING_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function MAX_MINT_AMOUNT_TOKENS() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
  "function mint(address to, uint256 amount)",
  "error MintAmountExceedsMax(uint256 amount, uint256 maxAmount)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
];

// How Sepolia's InputVerifier rejects an input proof made for another contract or user.
const INPUT_VERIFIER_ABI = ["error InvalidSigner(address signerRecovered)"];

type Context = {
  provider: JsonRpcProvider;
  rpcUrl: string;
  debug: boolean;
  refund: boolean;
  dispute: boolean;
  runLabel: string;
  escrowAddress: string;
  escrow: ConfidentialTodoEscrow;
  tokenAddress: string;
  token: Contract;
  symbol: string;
  decimals: number;
  rate: bigint;
  underlyingAddress: string;
  underlying: Contract;
  underlyingSymbol: string;
  underlyingDecimals: number;
  mintCap: bigint;
  amount: bigint;
};

// ----- Output --------------------------------------------------------------------------------------------

type Row = { step: string; outcome: "ok" | "FAIL" | "skip"; ms?: number; attempts?: number; tx?: string };

const rows: Row[] = [];
const secrets = new Set<string>();
// Gas used, by transaction hash, for the table at the end.
const gasUsed = new Map<string, bigint>();
// Printed after the table: what to run next.
const nextSteps: string[] = [];
let spentWei = 0n;
let mined = 0;
let unexpectedErrors = 0;
let balanceLine: string | undefined;

function keepSecret(value: string | undefined) {
  if (!value || value.length < 8) return;
  secrets.add(value);
  secrets.add(value.toLowerCase());
  if (value.startsWith("0x")) secrets.add(value.slice(2).toLowerCase());
}

/** Everything printed goes through here, so the RPC URL and the keys cannot leak into the log. */
function log(line = "") {
  let text = line;
  for (const secret of secrets) text = text.split(secret).join("[redacted]");
  console.log(text);
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** An error with its causes, as the SDK or ethers reported them. */
function describe(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 6; depth++) {
    if (!(current instanceof Error)) {
      parts.push(String(current));
      break;
    }
    const { code, statusCode } = current as { code?: unknown; statusCode?: unknown };
    const tags = [
      code === undefined ? "" : `code=${String(code)}`,
      statusCode === undefined ? "" : `status=${String(statusCode)}`,
    ];
    const tagText = tags.filter(Boolean).join(", ");
    parts.push(`${current.name}: ${current.message}${tagText ? ` [${tagText}]` : ""}`);
    if (current instanceof AggregateError) {
      for (const inner of current.errors)
        parts.push(inner instanceof Error ? `${inner.name}: ${inner.message}` : String(inner));
    }
    current = current.cause;
  }
  return parts.join("\n      caused by ");
}

// ----- Steps ---------------------------------------------------------------------------------------------

type Done<T> = { value: T; detail?: string | string[]; attempts?: number; tx?: string };

class StepFailure extends Error {
  constructor(
    message: string,
    readonly attempts?: number,
    readonly tx?: string,
  ) {
    super(message);
  }
}

/** Runs one step, logs it and records it for the table. Returns undefined when the step failed. */
async function step<T>(name: string, body: () => Promise<Done<T>>): Promise<T | undefined> {
  log(`\n${name}`);
  const started = performance.now();
  try {
    const { value, detail, attempts, tx } = await body();
    const ms = performance.now() - started;
    rows.push({ step: name, outcome: "ok", ms, attempts, tx });
    const lines = detail === undefined ? [] : Array.isArray(detail) ? detail : [detail];
    log(`  ok, ${seconds(ms)}${lines.length === 1 ? `: ${lines[0]}` : ""}`);
    if (lines.length > 1) for (const line of lines) log(`    ${line}`);
    return value;
  } catch (error) {
    const ms = performance.now() - started;
    const failure = error instanceof StepFailure ? error : undefined;
    rows.push({ step: name, outcome: "FAIL", ms, attempts: failure?.attempts, tx: failure?.tx });
    log(`  FAILED, ${seconds(ms)}: ${failure ? failure.message : describe(error)}`);
    return undefined;
  }
}

function skip(name: string, reason: string) {
  rows.push({ step: name, outcome: "skip" });
  log(`\n${name}\n  skipped: ${reason}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no result within ${ms / 1000} s (the smoke test's own limit)`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** A lazily built SDK instance that a failed attempt replaces. */
class SdkSlot {
  #sdk: Promise<ZamaSDK> | undefined;

  constructor(private readonly build: () => Promise<ZamaSDK>) {}

  get(): Promise<ZamaSDK> {
    return (this.#sdk ??= this.build());
  }

  /** The SDK keeps a failed start-up (FHE key, WASM) for good, so the next attempt gets a new instance. */
  reset() {
    const previous = this.#sdk;
    this.#sdk = undefined;
    previous?.then((sdk) => sdk.terminate()).catch(() => undefined);
  }
}

/** A relayer call with bounded retries. Each failure is logged as the SDK reported it. */
async function relayer<T>(slot: SdkSlot, call: (sdk: ZamaSDK) => Promise<T>): Promise<{ value: T; attempts: number }> {
  for (let attempt = 1; ; attempt++) {
    const started = performance.now();
    try {
      return { value: await withTimeout(slot.get().then(call), RELAYER_ATTEMPT_TIMEOUT_MS), attempts: attempt };
    } catch (error) {
      log(
        `  attempt ${attempt} of ${RELAYER_ATTEMPTS} failed, ${seconds(performance.now() - started)}: ${describe(error)}`,
      );
      slot.reset();
      if (attempt >= RELAYER_ATTEMPTS) {
        throw new StepFailure(`all ${RELAYER_ATTEMPTS} attempts failed, see above`, attempt);
      }
      const pause = RELAYER_BACKOFF_MS[Math.min(attempt, RELAYER_BACKOFF_MS.length) - 1];
      log(`  next attempt in ${pause / 1000} s`);
      await sleep(pause);
    }
  }
}

/** Sends a transaction and waits for it; counts what it cost even if it reverted. */
async function transact(
  send: () => Promise<TransactionResponse>,
  confirmations = 1,
): Promise<{ receipt: TransactionReceipt; tx: string }> {
  let response: TransactionResponse;
  try {
    response = await send();
  } catch (error) {
    throw new StepFailure(`not sent: ${revertReason(error)}`);
  }
  log(
    `  sent ${ETHERSCAN_TX}${response.hash}, waiting for ${confirmations} confirmation${confirmations > 1 ? "s" : ""}`,
  );
  try {
    const receipt = await response.wait(confirmations, TX_TIMEOUT_MS);
    if (!receipt) throw new Error("the RPC returned no receipt");
    spentWei += receipt.fee;
    mined += 1;
    gasUsed.set(response.hash, receipt.gasUsed);
    return { receipt, tx: response.hash };
  } catch (error) {
    const receipt = (error as { receipt?: { fee: bigint; gasUsed: bigint } | null }).receipt;
    if (receipt) {
      spentWei += receipt.fee;
      mined += 1;
      gasUsed.set(response.hash, receipt.gasUsed);
    }
    throw new StepFailure(
      `${receipt ? "reverted" : "not confirmed"}: ${revertReason(error)}`,
      undefined,
      response.hash,
    );
  }
}

// ----- Chain helpers -------------------------------------------------------------------------------------

let errorInterface: Interface | undefined;

function knownErrors(): Interface {
  return (errorInterface ??= new Interface([
    ...ConfidentialTodoEscrow__factory.createInterface().fragments.filter((fragment) => fragment.type === "error"),
    ...[...TOKEN_ABI, ...UNDERLYING_ABI, ...INPUT_VERIFIER_ABI].filter((line) => line.startsWith("error ")),
  ]));
}

/** Revert data, wherever the provider put it on the error. */
function revertData(error: unknown): string | undefined {
  type WithData = { data?: unknown; error?: WithData; info?: { error?: WithData } };
  const candidates = [error as WithData, (error as WithData)?.error, (error as WithData)?.info?.error];
  const data = candidates.map((candidate) => candidate?.data).find((value) => typeof value === "string");
  return typeof data === "string" && data.length >= 10 ? data : undefined;
}

function parseRevert(error: unknown): ErrorDescription | undefined {
  const data = revertData(error);
  if (!data) return undefined;
  try {
    return knownErrors().parseError(data) ?? undefined;
  } catch {
    return undefined;
  }
}

function formatError(parsed: ErrorDescription): string {
  return `${parsed.name}(${parsed.args.map(String).join(", ")})`;
}

function revertReason(error: unknown): string {
  const parsed = parseRevert(error);
  if (parsed) return formatError(parsed);
  const { shortMessage, message } = (error ?? {}) as { shortMessage?: string; message?: string };
  const data = revertData(error);
  if (data) return `${shortMessage ?? message ?? String(error)} (revert data ${data})`;
  // ethers reports an RPC that failed during eth_estimateGas as "missing revert data"; say what the RPC said.
  const rpc = (error as { info?: { error?: { message?: unknown } } } | undefined)?.info?.error?.message;
  const said = typeof rpc === "string" && rpc !== shortMessage ? ` (the RPC said: ${rpc})` : "";
  return `${shortMessage ?? message ?? String(error)}${said}`;
}

function hex(value: string): `0x${string}` {
  if (!/^0x[0-9a-fA-F]*$/.test(value)) throw new Error(`not a hex string: ${value}`);
  return value as `0x${string}`;
}

function randomAddress(): string {
  return getAddress(hexlify(randomBytes(20)));
}

function iso(unixSeconds: number | bigint): string {
  return new Date(Number(unixSeconds) * 1000).toISOString();
}

/** A todo reference as a client computes it: keccak256(abi.encode(label, salt)), salt random. */
function todoRef(ctx: Context): string {
  const salt = hexlify(randomBytes(32));
  return keccak256(AbiCoder.defaultAbiCoder().encode(["string", "bytes32"], [ctx.runLabel, salt]));
}

async function latestTimestamp(ctx: Context): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const block = await ctx.provider.getBlock("latest");
      if (!block) throw new Error("the RPC returned no latest block");
      return block.timestamp;
    } catch (error) {
      if (attempt >= READ_ATTEMPTS) throw error;
      await sleep(READ_RETRY_MS);
    }
  }
}

function tokens(ctx: Context, amount: bigint): string {
  return `${formatUnits(amount, ctx.decimals)} ${ctx.symbol}`;
}

function underlyingTokens(ctx: Context, amount: bigint): string {
  return `${formatUnits(amount, ctx.underlyingDecimals)} ${ctx.underlyingSymbol}`;
}

function hasEvent(
  ctx: Context,
  receipt: TransactionReceipt,
  name: "Locked" | "Released" | "Refunded" | "Contested" | "Resolved",
): boolean {
  return receipt.logs.some((entry) => {
    if (getAddress(entry.address) !== ctx.escrowAddress) return false;
    try {
      return ctx.escrow.interface.parseLog(entry)?.name === name;
    } catch {
      return false;
    }
  });
}

/** Gas of every transaction the run sends, whoever pays it. */
function plannedGas(refund: boolean, dispute: boolean, funding: boolean): bigint {
  let gas = GAS.setOperator + 2n * GAS.lock + GAS.release;
  if (funding) gas += GAS.mint + GAS.approve + GAS.wrap;
  if (refund) gas += GAS.lock + GAS.refund;
  if (dispute) gas += 2n * GAS.fund + 3n * GAS.lock + 3n * GAS.contest + 2n * GAS.resolve;
  return gas;
}

function plannedTransactions(refund: boolean, dispute: boolean, funding: boolean): number {
  // setOperator, two locks and the release; mint, approve and wrap; a lock and the refund; two ETH transfers,
  // three locks, three contests and two decisions.
  return 4 + (funding ? 3 : 0) + (refund ? 2 : 0) + (dispute ? 10 : 0);
}

/** The ETH the creator sends for the beneficiary's two contests and the mediator's two decisions. */
function disputeFunding(maxFeePerGas: bigint): { beneficiary: bigint; mediator: bigint } {
  return {
    beneficiary: 2n * GAS.contest * maxFeePerGas * DISPUTE_FUNDING_MARGIN,
    mediator: 2n * GAS.resolve * maxFeePerGas * DISPUTE_FUNDING_MARGIN,
  };
}

function lockCount(ctx: Context): bigint {
  return 1n + (ctx.refund ? 1n : 0n) + (ctx.dispute ? 3n : 0n);
}

function millionGas(gas: bigint): string {
  return (Number(gas) / 1e6).toFixed(1);
}

// ----- Relayer helpers -----------------------------------------------------------------------------------

const sdkLogger: GenericLogger = {
  error: (message, data) => log(`  [sdk error] ${message}${sdkData(data)}`),
  warn: (message, data) => log(`  [sdk warn] ${message}${sdkData(data)}`),
  info: (message, data) => log(`  [sdk info] ${message}${sdkData(data)}`),
  debug: (message, data) => log(`  [sdk debug] ${message}${sdkData(data)}`),
};

function sdkData(data: Record<string, unknown> | undefined): string {
  if (!data) return "";
  try {
    return ` ${JSON.stringify(data, (_, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value instanceof Error ? describe(value) : value,
    )}`;
  } catch {
    return "";
  }
}

/** An SDK instance for Sepolia; with a signer it can user-decrypt as that account. */
function sdkSlot(ctx: Context, signer?: Signer): SdkSlot {
  return new SdkSlot(async () => {
    const chain = { ...sepoliaFhe, network: ctx.rpcUrl };
    let zamaSigner: EthersSigner | undefined;
    if (signer) {
      zamaSigner = new EthersSigner({ signer });
      // Otherwise the account is looked up in the background, and a decryption may start before it is known.
      await zamaSigner.refreshWalletAccount();
    }
    return new ZamaSDK(
      createConfig({
        chains: [chain],
        provider: new EthersProvider({ provider: ctx.provider }),
        signer: zamaSigner,
        relayers: { [chain.id]: nodeRelayer({ timeout: RELAYER_REQUEST_TIMEOUT_MS, debug: ctx.debug }) },
        storage: new MemoryStorage(),
        logger: ctx.debug ? sdkLogger : undefined,
      }),
    );
  });
}

function clearValueOf(values: Record<string, unknown>, handle: string): bigint {
  const entry = Object.entries(values).find(([key]) => key.toLowerCase() === handle.toLowerCase());
  if (!entry) throw new Error(`the SDK returned no clear value for ${handle}`);
  const value = entry[1];
  if (typeof value === "bigint") return value;
  if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) return BigInt(value);
  throw new Error(`the clear value of ${handle} is not a number: ${String(value)}`);
}

async function encrypt(ctx: Context, slot: SdkSlot, amount: bigint, user: string) {
  return relayer(slot, (sdk) =>
    sdk.encrypt({
      values: [{ type: "euint64", value: amount }],
      contractAddress: hex(ctx.escrowAddress),
      userAddress: hex(user),
    }),
  );
}

/** User decryption through the relayer, signed by the slot's account. */
async function userDecrypt(
  slot: SdkSlot,
  handle: string,
  contract: string,
): Promise<{ value: bigint; attempts?: number }> {
  // A balance that was never written has no ciphertext yet; the SDK answers 0 without asking the relayer.
  if (handle === ZeroHash) return { value: 0n };
  const { value, attempts } = await relayer(slot, (sdk) =>
    sdk.decryption.decryptValues([{ encryptedValue: hex(handle), contractAddress: hex(contract) }]),
  );
  return { value: clearValueOf(value, handle), attempts };
}

async function decryptBalance(ctx: Context, slot: SdkSlot, holder: string): Promise<Done<bigint>> {
  const handle: string = await ctx.token.confidentialBalanceOf(holder);
  const { value, attempts } = await userDecrypt(slot, handle, ctx.tokenAddress);
  return { value, attempts, detail: handle === ZeroHash ? `${tokens(ctx, value)}, never funded` : tokens(ctx, value) };
}

// ----- Steps shared by the full run ----------------------------------------------------------------------

/** A mediator named at lock and the seconds it has to decide, counted from the contest. */
type Mediation = { address: string; period: number };

async function expectEscrow(
  ctx: Context,
  creator: string,
  ref: string,
  status: StatusName,
  beneficiary: string,
  which?: string,
  mediation?: Mediation,
): Promise<string | undefined> {
  return step(`escrowOf: ${status}${which ? ` (${which})` : ""}`, async () => {
    const escrow = await ctx.escrow.escrowOf(creator, ref);
    const actual = STATUS[Number(escrow.status)] ?? `status ${escrow.status}`;
    if (actual !== status) throw new Error(`escrowOf says ${actual}`);
    if (getAddress(escrow.beneficiary) !== getAddress(beneficiary)) {
      throw new Error(`the beneficiary is ${escrow.beneficiary}, not ${beneficiary}`);
    }
    if (escrow.auditor !== ZeroAddress) {
      throw new Error(`the escrow names ${escrow.auditor} as its auditor, not nobody`);
    }
    if (!mediation) {
      if (escrow.mediator !== ZeroAddress || escrow.mediatorPeriod !== 0n) {
        throw new Error(`the escrow names ${escrow.mediator} as its mediator, not nobody`);
      }
    } else if (
      getAddress(escrow.mediator) !== getAddress(mediation.address) ||
      escrow.mediatorPeriod !== BigInt(mediation.period)
    ) {
      throw new Error(
        `the escrow names ${escrow.mediator} with ${escrow.mediatorPeriod} s to decide, ` +
          `not ${mediation.address} with ${mediation.period} s`,
      );
    }
    if (status === "Contested" && escrow.decideBy === 0n) throw new Error("the escrow is contested without decideBy");
    const detail = [`amount handle ${escrow.amount}`];
    if (escrow.decideBy !== 0n) detail.push(`the mediator may decide until ${iso(escrow.decideBy)}`);
    return { value: escrow.amount, detail };
  });
}

/** Decrypts `holder`'s balance and expects it `rise` above `before`. */
async function expectBalanceRise(
  ctx: Context,
  name: string,
  slot: SdkSlot,
  holder: string,
  before: bigint | undefined,
  rise: bigint,
) {
  if (before === undefined) {
    skip(name, "the balance before is unknown");
    return;
  }
  await step(name, async () => {
    const after = await decryptBalance(ctx, slot, holder);
    if (after.value - before !== rise) {
      throw new StepFailure(
        `the balance went from ${tokens(ctx, before)} to ${tokens(ctx, after.value)}, not up by ${tokens(ctx, rise)}`,
        after.attempts,
      );
    }
    return { ...after, detail: `${tokens(ctx, before)} before, ${tokens(ctx, after.value)} after` };
  });
}

async function expectDecrypted(
  ctx: Context,
  name: string,
  slot: SdkSlot,
  handle: string,
  contract: string,
  expected: bigint,
): Promise<bigint | undefined> {
  return step(name, async () => {
    const { value, attempts } = await userDecrypt(slot, handle, contract);
    if (value !== expected) {
      throw new StepFailure(`decrypted ${tokens(ctx, value)}, expected ${tokens(ctx, expected)}`, attempts);
    }
    return { value, attempts, detail: tokens(ctx, value) };
  });
}

/** Encrypts `amount` for (escrow, creator) and locks it under a fresh todoRef, with no auditor. */
async function lock(
  ctx: Context,
  slot: SdkSlot,
  creator: Wallet,
  beneficiary: string,
  names: { encrypt: string; lock: string },
  amount: bigint,
  duration: number,
  mediation?: Mediation,
): Promise<{ ref: string; deadline: number } | undefined> {
  const input = await step(names.encrypt, async () => {
    const { value, attempts } = await encrypt(ctx, slot, amount, creator.address);
    return { value, attempts, detail: `handle ${value.encryptedValues[0]}` };
  });
  if (!input) {
    skip(names.lock, "there is no encrypted amount");
    return undefined;
  }
  return step(names.lock, async () => {
    const ref = todoRef(ctx);
    const deadline = (await latestTimestamp(ctx)) + duration;
    const escrow = ctx.escrow.connect(creator);
    const { receipt, tx } = await transact(
      () =>
        escrow.lock(
          ref,
          beneficiary,
          input.encryptedValues[0],
          input.inputProof,
          deadline,
          ZeroAddress,
          mediation?.address ?? ZeroAddress,
          mediation?.period ?? 0,
        ),
      CONFIRMATIONS_BEFORE_DECRYPT,
    );
    if (!hasEvent(ctx, receipt, "Locked")) throw new StepFailure("the receipt has no Locked event", undefined, tx);
    const detail = [`todoRef ${ref}`, `deadline ${iso(deadline)}`];
    if (mediation) detail.push(`mediator ${mediation.address}, ${mediation.period / 86_400} days to decide`);
    return { value: { ref, deadline }, tx, detail };
  });
}

/** ETH from the creator to an account made for the run, which pays its gas with it. */
async function sendEth(ctx: Context, creator: Wallet, to: string, value: bigint, name: string) {
  return step(name, async () => {
    const { tx } = await transact(() => creator.sendTransaction({ to, value }));
    return { value: true, tx, detail: `${formatEther(value)} ETH to ${to}` };
  });
}

/** `by` contests `creator`'s escrow under `ref`; returns the escrow's decideBy. */
async function contest(ctx: Context, by: BaseWallet, creator: string, ref: string, which: string) {
  return step(`contest (${which})`, async () => {
    const { receipt, tx } = await transact(() => ctx.escrow.connect(by).contest(creator, ref));
    if (!hasEvent(ctx, receipt, "Contested")) {
      throw new StepFailure("the receipt has no Contested event", undefined, tx);
    }
    const [escrow, block] = await Promise.all([
      ctx.escrow.escrowOf(creator, ref, { blockTag: receipt.blockNumber }),
      ctx.provider.getBlock(receipt.blockNumber),
    ]);
    if (!block) throw new StepFailure(`the RPC returned no block ${receipt.blockNumber}`, undefined, tx);
    const expected = BigInt(block.timestamp + MEDIATOR_PERIOD);
    if (escrow.decideBy !== expected) {
      throw new StepFailure(`decideBy is ${escrow.decideBy}, not the contest's block time + 7 days`, undefined, tx);
    }
    return { value: escrow.decideBy, tx, detail: `by ${by.address}; the mediator may decide until ${iso(expected)}` };
  });
}

/** The mediator decides `creator`'s contested escrow under `ref`. */
async function resolve(ctx: Context, mediator: BaseWallet, creator: string, ref: string, toBeneficiary: boolean) {
  const paid = toBeneficiary ? "Released" : "Refunded";
  return step(`resolve for the ${toBeneficiary ? "beneficiary" : "creator"}`, async () => {
    const escrow = ctx.escrow.connect(mediator);
    const { receipt, tx } = await transact(
      () => escrow.resolve(creator, ref, toBeneficiary),
      CONFIRMATIONS_BEFORE_DECRYPT,
    );
    if (!hasEvent(ctx, receipt, "Resolved") || !hasEvent(ctx, receipt, paid)) {
      throw new StepFailure(`the receipt lacks the Resolved or the ${paid} event`, undefined, tx);
    }
    return { value: true, tx };
  });
}

/** Mints, approves and wraps what the creator lacks. */
async function fund(ctx: Context, creator: Wallet, shortfall: bigint) {
  const needed = shortfall * ctx.rate;
  const underlying = new Contract(ctx.underlyingAddress, UNDERLYING_ABI, creator);
  const token = new Contract(ctx.tokenAddress, TOKEN_ABI, creator);

  const holdings = await step(`read ${ctx.underlyingSymbol} balance and allowance`, async () => {
    const [held, allowance]: bigint[] = await Promise.all([
      ctx.underlying.balanceOf(creator.address),
      ctx.underlying.allowance(creator.address, ctx.tokenAddress),
    ]);
    return {
      value: { held, allowance },
      detail: `${underlyingTokens(ctx, held)} held, ${underlyingTokens(ctx, allowance)} approved for ${ctx.symbol}`,
    };
  });
  if (!holdings) {
    skip(`wrap ${underlyingTokens(ctx, needed)}`, `the ${ctx.underlyingSymbol} balance and allowance are unknown`);
    return;
  }

  if (holdings.held >= needed) {
    skip(`mint ${ctx.underlyingSymbol}`, `the creator holds ${underlyingTokens(ctx, holdings.held)} already`);
  } else {
    const toMint = needed - holdings.held;
    await step(`mint ${underlyingTokens(ctx, toMint)}`, async () => {
      if (toMint > ctx.mintCap) {
        throw new Error(
          `${ctx.underlyingSymbol} mints at most ${underlyingTokens(ctx, ctx.mintCap)} a call; lower SMOKE_AMOUNT`,
        );
      }
      const { tx } = await transact(() => underlying.mint(creator.address, toMint));
      return { value: true, tx };
    });
  }

  if (holdings.allowance >= needed) {
    skip(`approve ${ctx.underlyingSymbol}`, `the allowance of ${underlyingTokens(ctx, holdings.allowance)} is enough`);
  } else {
    if (holdings.allowance > 0n) {
      // USDTMock, like USDT, refuses to change a non-zero allowance to another non-zero one.
      await step(`reset ${ctx.underlyingSymbol} allowance to 0`, async () => {
        const { tx } = await transact(() => underlying.approve(ctx.tokenAddress, 0n));
        return { value: true, tx };
      });
    }
    await step(`approve ${underlyingTokens(ctx, needed)}`, async () => {
      const { tx } = await transact(() => underlying.approve(ctx.tokenAddress, needed));
      return { value: true, tx };
    });
  }

  await step(`wrap ${underlyingTokens(ctx, needed)}`, async () => {
    const { tx } = await transact(() => token.wrap(creator.address, needed));
    return { value: true, tx, detail: `into ${tokens(ctx, shortfall)}` };
  });
}

// ----- Runs ----------------------------------------------------------------------------------------------

async function dryRun(ctx: Context) {
  const sdk = sdkSlot(ctx);
  const stranger = randomAddress();

  const input = await step(`encrypt ${tokens(ctx, ctx.amount)} for (escrow, random address)`, async () => {
    const { value, attempts } = await encrypt(ctx, sdk, ctx.amount, stranger);
    const proofBytes = (value.inputProof.length - 2) / 2;
    return {
      value,
      attempts,
      detail: [`user ${stranger}`, `handle ${value.encryptedValues[0]}, proof ${proofBytes} bytes`],
    };
  });

  const simulation = "simulate the lock (eth_call)";
  if (input) {
    await step(simulation, async () => {
      const deadline = (await latestTimestamp(ctx)) + LOCK_SECONDS;
      try {
        await ctx.escrow.lock.staticCall(
          todoRef(ctx),
          randomAddress(),
          input.encryptedValues[0],
          input.inputProof,
          deadline,
          ZeroAddress,
          ZeroAddress,
          0,
          {
            from: stranger,
          },
        );
      } catch (error) {
        const parsed = parseRevert(error);
        if (parsed?.name === "ERC7984UnauthorizedSpender") {
          return {
            value: true,
            detail: [
              `reverted with ${formatError(parsed)}, as it should:`,
              "the escrow verified the input proof and called the token, which only misses the operator approval",
            ],
          };
        }
        if (parsed?.name === "InvalidSigner") {
          throw new Error(`Sepolia's InputVerifier refused the relayer's input proof: ${formatError(parsed)}`);
        }
        throw new Error(`unexpected revert: ${revertReason(error)}`);
      }
      throw new Error("the lock did not revert, although nobody made the escrow an operator of the random address");
    });
  } else {
    skip(simulation, "there is no encrypted amount");
  }

  // No user decryption without a key and an ACL grant, but a public decryption goes through the same relayer
  // and KMS: take the newest amount cUSDTMock made publicly decryptable for an unwrap.
  const decryption = "public decrypt (relayer and KMS)";
  const published = await findPublishedAmount(ctx);
  if ("handle" in published) {
    await step(decryption, async () => {
      const { value, attempts } = await relayer(sdk, (zama) =>
        zama.decryption.decryptPublicValues([hex(published.handle)]),
      );
      const clear = clearValueOf(value.clearValues, published.handle);
      return {
        value: clear,
        attempts,
        detail: [
          `handle ${published.handle}, unwrap requested in block ${published.block}`,
          `${tokens(ctx, clear)}, with the KMS signatures`,
        ],
      };
    });
  } else {
    skip(decryption, published.reason);
  }
  sdk.reset();

  const gasPrice = (await ctx.provider.getFeeData()).gasPrice ?? 0n;
  const amount = tokens(ctx, ctx.amount);
  const locks = lockCount(ctx);
  const cheapest = plannedGas(ctx.refund, ctx.dispute, false);
  const dearest = plannedGas(ctx.refund, ctx.dispute, true);
  const eth = (gas: bigint) => Number(formatEther(gas * gasPrice)).toFixed(4);
  const operatorHours = (ctx.dispute ? DISPUTE_OPERATOR_SECONDS : OPERATOR_SECONDS) / 3600;
  const few = plannedTransactions(ctx.refund, ctx.dispute, false);
  const many = plannedTransactions(ctx.refund, ctx.dispute, true);
  const gwei = Number(formatUnits(gasPrice, "gwei")).toFixed(2);
  const leftovers = ctx.dispute ? ", and the ETH the beneficiary and the mediator do not spend with them" : "";
  log(`
Plan of the full run, npm run smoke:sepolia
  creator      the DEPLOYER_PRIVATE_KEY account, which pays the gas (this dry run did not read the key)
  beneficiary  a wallet made in memory, key never printed: signs decryption requests${ctx.dispute ? " and contests" : ", needs no ETH"}
  1 fund       decrypt the creator's ${ctx.symbol}; below ${locks > 1n ? `${locks} x ${amount}` : amount}: mint ${ctx.underlyingSymbol}, approve, wrap
  2 operator   setOperator(escrow, now + ${operatorHours} h)
  3 lock       encrypt ${amount} for (escrow, creator), lock it under a fresh todoRef until now + 1 day,
               no auditor, no mediator
  4 check      escrowOf shows Locked, no auditor, no mediator; the amount decrypts to ${amount} for the creator
               and the beneficiary
  5 shortfall  lock ${tokens(ctx, MAX_UINT64)} under a second todoRef: it goes through and decrypts to 0
  6 release    release the first lock; escrowOf shows Released; the beneficiary's balance decrypts to ${amount}
  7 refund     ${ctx.refund ? "included" : "only with SMOKE_REFUND=1"}: lock with a 90 s deadline, wait, refund; the creator's balance rises by ${amount}
  8 dispute    ${ctx.dispute ? "included" : "only with SMOKE_DISPUTE=1"}: send the beneficiary and a mediator made in memory ETH for their gas;
               twice lock ${amount} with the mediator and 7 days to decide, the beneficiary contests, the mediator
               decides, once for the beneficiary and once for the creator, whose balance rises by ${amount};
               a third lock pays the creator, who contests it, under a mediator nobody holds the key to
  9 claim      after a run with SMOKE_DISPUTE=1, 7 days later: SMOKE_CLAIM=<todoRef of the third lock>,
               a run of its own, in which the creator claims it: 1 transaction, about ${millionGas(GAS.claim)} M gas
  cost         ${few} transactions, ${many} if step 1 wraps: about ${millionGas(cheapest)} to ${millionGas(dearest)} M gas,
               ${eth(cheapest)} to ${eth(dearest)} ETH at the current ${gwei} gwei;
               what the beneficiary receives stays with it${leftovers}`);
}

/** The newest amount the token made publicly decryptable, searched backwards in chunks the RPC accepts. */
async function findPublishedAmount(ctx: Context): Promise<{ handle: string; block: number } | { reason: string }> {
  const event = ctx.token.interface.getEvent("UnwrapRequested");
  if (!event) return { reason: "the token ABI has no UnwrapRequested event" };
  let chunk = UNWRAP_SEARCH_CHUNK;
  try {
    const latest = await ctx.provider.getBlockNumber();
    const floor = latest - UNWRAP_SEARCH_BLOCKS;
    for (let to = latest - UNWRAP_MIN_AGE_BLOCKS; to > floor; ) {
      const from = Math.max(floor + 1, to - chunk + 1);
      let logs;
      try {
        logs = await ctx.provider.getLogs({
          address: ctx.tokenAddress,
          topics: [event.topicHash],
          fromBlock: from,
          toBlock: to,
        });
      } catch (error) {
        // Some RPC plans cap eth_getLogs ranges well below 500 blocks.
        if (chunk === UNWRAP_SEARCH_CHUNK) {
          chunk = 50;
          continue;
        }
        throw error;
      }
      const newest = logs.at(-1);
      if (newest) {
        const handle: string = ctx.token.interface.decodeEventLog(event, newest.data, newest.topics).amount;
        return { handle, block: newest.blockNumber };
      }
      to = from - 1;
    }
    return { reason: `${ctx.symbol} published no amount in the last ${UNWRAP_SEARCH_BLOCKS} blocks` };
  } catch (error) {
    return { reason: `the RPC did not return ${ctx.symbol}'s UnwrapRequested logs: ${revertReason(error)}` };
  }
}

function creatorFromEnv(ctx: Context): Wallet {
  const key = process.env.DEPLOYER_PRIVATE_KEY?.trim();
  if (!key) {
    throw new Error("The full run needs DEPLOYER_PRIVATE_KEY. The dry run needs no key: npm run smoke:sepolia:dry");
  }
  keepSecret(key);
  try {
    return new Wallet(key.startsWith("0x") ? key : `0x${key}`, ctx.provider);
  } catch {
    throw new Error("DEPLOYER_PRIVATE_KEY is not a valid private key.");
  }
}

async function fullRun(ctx: Context) {
  const creator = creatorFromEnv(ctx);
  const beneficiary = Wallet.createRandom(ctx.provider);
  keepSecret(beneficiary.privateKey);
  keepSecret(beneficiary.mnemonic?.phrase);

  const creatorSdk = sdkSlot(ctx, creator);
  const beneficiarySdk = sdkSlot(ctx, beneficiary);
  const startBalance = await ctx.provider.getBalance(creator.address);

  const ready = await step("creator and beneficiary", async () => {
    const [creatorBlocked, beneficiaryBlocked, fees] = await Promise.all([
      ctx.token.isBlocked(creator.address),
      ctx.token.isBlocked(beneficiary.address),
      ctx.provider.getFeeData(),
    ]);
    if (creatorBlocked || beneficiaryBlocked) throw new Error(`${ctx.symbol} blocks the creator or the beneficiary`);
    let estimate = plannedGas(ctx.refund, ctx.dispute, true) * (fees.gasPrice ?? 0n);
    if (ctx.dispute) {
      const funding = disputeFunding(fees.maxFeePerGas ?? fees.gasPrice ?? 0n);
      estimate += funding.beneficiary + funding.mediator;
    }
    if (startBalance < estimate) {
      throw new Error(
        `the creator holds ${formatEther(startBalance)} ETH, and the run may cost about ${formatEther(estimate)} ETH`,
      );
    }
    return {
      value: true,
      detail: [
        `creator ${creator.address}, ${formatEther(startBalance)} ETH`,
        `beneficiary ${beneficiary.address}, made for this run`,
      ],
    };
  });
  if (!ready) return;

  // 1. Fund the creator in the confidential token if needed.
  const required = ctx.amount * lockCount(ctx);
  const balance = await step(`decrypt creator's ${ctx.symbol} balance`, () =>
    decryptBalance(ctx, creatorSdk, creator.address),
  );
  if (balance !== undefined && balance >= required) {
    skip(`fund the creator`, `the creator holds ${tokens(ctx, balance)}, the run needs ${tokens(ctx, required)}`);
  } else {
    await fund(ctx, creator, balance === undefined ? required : required - balance);
  }

  // 2. Make the escrow an operator of the creator's balance.
  const operatorSeconds = ctx.dispute ? DISPUTE_OPERATOR_SECONDS : OPERATOR_SECONDS;
  await step(`setOperator(escrow, now + ${operatorSeconds / 3600} h)`, async () => {
    const until = (await latestTimestamp(ctx)) + operatorSeconds;
    const token = new Contract(ctx.tokenAddress, TOKEN_ABI, creator);
    const { receipt, tx } = await transact(() => token.setOperator(ctx.escrowAddress, until));
    const operator: boolean = await ctx.token.isOperator(creator.address, ctx.escrowAddress, {
      blockTag: receipt.blockNumber,
    });
    if (!operator) throw new StepFailure("isOperator(creator, escrow) is false after the transaction", undefined, tx);
    return { value: true, tx, detail: `until ${iso(until)}` };
  });

  // 3. and 4. Lock the amount, and read it back as creator and beneficiary.
  const amount = tokens(ctx, ctx.amount);
  const first = await lock(
    ctx,
    creatorSdk,
    creator,
    beneficiary.address,
    { encrypt: `encrypt ${amount}`, lock: `lock ${amount}` },
    ctx.amount,
    LOCK_SECONDS,
  );
  const firstHandle = first && (await expectEscrow(ctx, creator.address, first.ref, "Locked", beneficiary.address));
  if (firstHandle) {
    await expectDecrypted(ctx, "decrypt amount as creator", creatorSdk, firstHandle, ctx.escrowAddress, ctx.amount);
    await expectDecrypted(
      ctx,
      "decrypt amount as beneficiary",
      beneficiarySdk,
      firstHandle,
      ctx.escrowAddress,
      ctx.amount,
    );
  } else {
    skip("decrypt the locked amount", "there is no lock to read");
  }

  // 5. An underfunded lock goes through and holds an encrypted 0.
  const short = await lock(
    ctx,
    creatorSdk,
    creator,
    beneficiary.address,
    { encrypt: "encrypt uint64 max", lock: "lock uint64 max (underfunded)" },
    MAX_UINT64,
    LOCK_SECONDS,
  );
  const shortHandle =
    short && (await expectEscrow(ctx, creator.address, short.ref, "Locked", beneficiary.address, "underfunded"));
  if (shortHandle) {
    await expectDecrypted(ctx, "decrypt underfunded amount", creatorSdk, shortHandle, ctx.escrowAddress, 0n);
  } else {
    skip("decrypt underfunded amount", "there is no underfunded lock to read");
  }

  // 6. Release the first lock to the beneficiary.
  if (first) {
    const released = await step("release", async () => {
      const escrow = ctx.escrow.connect(creator);
      const { receipt, tx } = await transact(() => escrow.release(first.ref), CONFIRMATIONS_BEFORE_DECRYPT);
      if (!hasEvent(ctx, receipt, "Released"))
        throw new StepFailure("the receipt has no Released event", undefined, tx);
      return { value: true, tx };
    });
    if (released) {
      await expectEscrow(ctx, creator.address, first.ref, "Released", beneficiary.address);
      await step(`decrypt beneficiary's ${ctx.symbol} balance`, async () => {
        const done = await decryptBalance(ctx, beneficiarySdk, beneficiary.address);
        if (done.value !== ctx.amount) {
          throw new StepFailure(`decrypted ${tokens(ctx, done.value)}, expected ${amount}`, done.attempts);
        }
        return done;
      });
    } else {
      skip(`decrypt beneficiary's ${ctx.symbol} balance`, "nothing was released");
    }
  } else {
    skip("release", "there is no lock to release");
  }

  // 7. Optionally, lock with a short deadline and take the amount back.
  if (!ctx.refund) {
    skip("refund", "set SMOKE_REFUND=1 to include it");
  } else {
    const refundable = await lock(
      ctx,
      creatorSdk,
      creator,
      beneficiary.address,
      { encrypt: `encrypt ${amount} (refund)`, lock: `lock ${amount}, 90 s deadline` },
      ctx.amount,
      REFUND_LOCK_SECONDS,
    );
    if (!refundable) {
      skip("refund", "there is no lock to refund");
    } else {
      const handle = await expectEscrow(
        ctx,
        creator.address,
        refundable.ref,
        "Locked",
        beneficiary.address,
        "refund lock",
      );
      if (handle) {
        await expectDecrypted(ctx, "decrypt refund lock as creator", creatorSdk, handle, ctx.escrowAddress, ctx.amount);
      } else {
        skip("decrypt refund lock as creator", "there is no amount handle to read");
      }
      const before = await step(`decrypt creator's balance before refund`, () =>
        decryptBalance(ctx, creatorSdk, creator.address),
      );
      const due = await step("wait for a block past the deadline", async () => {
        const giveUp = Date.now() + REFUND_WAIT_LIMIT_MS;
        for (;;) {
          const block = await ctx.provider.getBlock("latest");
          if (block && block.timestamp > refundable.deadline) {
            return { value: true, detail: `block ${block.number} at ${iso(block.timestamp)}` };
          }
          if (Date.now() > giveUp) throw new Error(`no block past ${iso(refundable.deadline)} yet`);
          await sleep(6_000);
        }
      });
      const refunded =
        due &&
        (await step("refund", async () => {
          const escrow = ctx.escrow.connect(creator);
          const { receipt, tx } = await transact(() => escrow.refund(refundable.ref), CONFIRMATIONS_BEFORE_DECRYPT);
          if (!hasEvent(ctx, receipt, "Refunded"))
            throw new StepFailure("the receipt has no Refunded event", undefined, tx);
          return { value: true, tx };
        }));
      if (refunded) {
        await expectEscrow(ctx, creator.address, refundable.ref, "Refunded", beneficiary.address, "refund lock");
        if (before === undefined) {
          skip(`decrypt creator's balance after refund`, "the balance before the refund is unknown");
        } else {
          await step(`decrypt creator's balance after refund`, async () => {
            const after = await decryptBalance(ctx, creatorSdk, creator.address);
            if (after.value - before !== ctx.amount) {
              throw new StepFailure(
                `the balance went from ${tokens(ctx, before)} to ${tokens(ctx, after.value)}, not up by ${amount}`,
                after.attempts,
              );
            }
            return { ...after, detail: `${tokens(ctx, before)} before, ${tokens(ctx, after.value)} after` };
          });
        }
      } else {
        skip("decrypt creator's balance after refund", "nothing was refunded");
      }
    }
  }

  // 8. Optionally, two disputes decided each way, and a third left to the mediator's silence.
  if (!ctx.dispute) {
    skip("dispute", "set SMOKE_DISPUTE=1 to include it");
  } else {
    await disputes(ctx, creator, creatorSdk, beneficiary, beneficiarySdk);
  }

  creatorSdk.reset();
  beneficiarySdk.reset();
  const endBalance = await ctx.provider.getBalance(creator.address);
  balanceLine = `the creator went from ${formatEther(startBalance)} to ${formatEther(endBalance)} ETH`;
}

async function disputes(
  ctx: Context,
  creator: Wallet,
  creatorSdk: SdkSlot,
  beneficiary: BaseWallet,
  beneficiarySdk: SdkSlot,
) {
  const mediator = Wallet.createRandom(ctx.provider);
  keepSecret(mediator.privateKey);
  keepSecret(mediator.mnemonic?.phrase);
  const mediation: Mediation = { address: mediator.address, period: MEDIATOR_PERIOD };
  const amount = tokens(ctx, ctx.amount);

  // The beneficiary contests twice and the mediator decides twice, each with ETH from the creator.
  const fees = await ctx.provider.getFeeData();
  const funding = disputeFunding(fees.maxFeePerGas ?? fees.gasPrice ?? 0n);
  const beneficiaryFunded = await sendEth(
    ctx,
    creator,
    beneficiary.address,
    funding.beneficiary,
    "send the beneficiary ETH for two contests",
  );
  const mediatorFunded = await sendEth(
    ctx,
    creator,
    mediator.address,
    funding.mediator,
    "send the mediator, made for this run, ETH for two decisions",
  );

  for (const toBeneficiary of [true, false]) {
    const which = toBeneficiary ? "for the beneficiary" : "for the creator";
    const payee = toBeneficiary
      ? { slot: beneficiarySdk, address: beneficiary.address, name: "beneficiary's" }
      : { slot: creatorSdk, address: creator.address, name: "creator's" };
    const locked = await lock(
      ctx,
      creatorSdk,
      creator,
      beneficiary.address,
      { encrypt: `encrypt ${amount} (dispute ${which})`, lock: `lock ${amount} with a mediator (dispute ${which})` },
      ctx.amount,
      LOCK_SECONDS,
      mediation,
    );
    if (!locked) {
      skip(`dispute ${which}`, "there is no lock to contest");
      continue;
    }
    await expectEscrow(ctx, creator.address, locked.ref, "Locked", beneficiary.address, `dispute ${which}`, mediation);
    if (!beneficiaryFunded) {
      skip(`dispute ${which}`, "the beneficiary has no ETH to contest with");
      continue;
    }
    const decideBy = await contest(ctx, beneficiary, creator.address, locked.ref, `dispute ${which}`);
    if (decideBy === undefined) {
      skip(`resolve ${which}`, "the escrow is not contested");
      continue;
    }
    await expectEscrow(
      ctx,
      creator.address,
      locked.ref,
      "Contested",
      beneficiary.address,
      `dispute ${which}`,
      mediation,
    );
    if (!mediatorFunded) {
      skip(`resolve ${which}`, "the mediator has no ETH to decide with");
      continue;
    }
    const before = await step(`decrypt ${payee.name} balance before the decision`, () =>
      decryptBalance(ctx, payee.slot, payee.address),
    );
    const resolved = await resolve(ctx, mediator, creator.address, locked.ref, toBeneficiary);
    if (!resolved) {
      skip(`decrypt ${payee.name} balance after the decision`, "the mediator did not decide");
      continue;
    }
    await expectEscrow(
      ctx,
      creator.address,
      locked.ref,
      toBeneficiary ? "Released" : "Refunded",
      beneficiary.address,
      `dispute ${which}`,
      mediation,
    );
    await expectBalanceRise(
      ctx,
      `decrypt ${payee.name} balance after the decision`,
      payee.slot,
      payee.address,
      before,
      ctx.amount,
    );
  }

  // The third lock pays the creator itself, so that the claim needs no key but the creator's, and its mediator
  // is an address nobody holds the key to, so that it stays silent. The claim can follow in 7 days.
  const silent: Mediation = { address: randomAddress(), period: MEDIATOR_PERIOD };
  const which = "left to a silent mediator";
  const open = await lock(
    ctx,
    creatorSdk,
    creator,
    creator.address,
    { encrypt: `encrypt ${amount} (${which})`, lock: `lock ${amount} for the creator itself (${which})` },
    ctx.amount,
    LOCK_SECONDS,
    silent,
  );
  if (!open) {
    skip(`contest (${which})`, "there is no lock to contest");
    return;
  }
  await expectEscrow(ctx, creator.address, open.ref, "Locked", creator.address, which, silent);
  const decideBy = await contest(ctx, creator, creator.address, open.ref, which);
  if (decideBy !== undefined) {
    await expectEscrow(ctx, creator.address, open.ref, "Contested", creator.address, which, silent);
    nextSteps.push(
      `The claim can follow from ${iso(decideBy + 1n)}, with the same ESCROW_ADDRESS:`,
      `  SMOKE_CLAIM=${open.ref} npm run smoke:sepolia`,
    );
  }
}

/** The second run of SMOKE_DISPUTE: the creator claims the lock it left to a silent mediator. */
async function claimRun(ctx: Context, ref: string) {
  const creator = creatorFromEnv(ctx);
  const creatorSdk = sdkSlot(ctx, creator);
  const startBalance = await ctx.provider.getBalance(creator.address);

  const open = await step("escrowOf: Contested, the mediator's time over", async () => {
    const escrow = await ctx.escrow.escrowOf(creator.address, ref);
    const status = STATUS[Number(escrow.status)] ?? `status ${escrow.status}`;
    if (status !== "Contested") throw new Error(`escrowOf(${creator.address}, ${ref}) says ${status}, not Contested`);
    if (getAddress(escrow.beneficiary) !== creator.address) {
      throw new Error(`only its beneficiary ${escrow.beneficiary} can claim it, not ${creator.address}`);
    }
    const now = await latestTimestamp(ctx);
    if (BigInt(now) <= escrow.decideBy) {
      throw new Error(`the mediator may decide until ${iso(escrow.decideBy)}; claim after that`);
    }
    return {
      value: {
        handle: escrow.amount,
        mediation: { address: escrow.mediator, period: Number(escrow.mediatorPeriod) },
      },
      detail: [`mediator ${escrow.mediator}, silent until ${iso(escrow.decideBy)}`, `amount handle ${escrow.amount}`],
    };
  });
  if (!open) return;

  const locked = await step("decrypt the locked amount as creator", async () => {
    const { value, attempts } = await userDecrypt(creatorSdk, open.handle, ctx.escrowAddress);
    return { value, attempts, detail: tokens(ctx, value) };
  });
  const before = await step("decrypt creator's balance before the claim", () =>
    decryptBalance(ctx, creatorSdk, creator.address),
  );
  const claimed = await step("claim", async () => {
    const escrow = ctx.escrow.connect(creator);
    const { receipt, tx } = await transact(() => escrow.claim(creator.address, ref), CONFIRMATIONS_BEFORE_DECRYPT);
    if (!hasEvent(ctx, receipt, "Released")) throw new StepFailure("the receipt has no Released event", undefined, tx);
    return { value: true, tx };
  });
  if (claimed) {
    await expectEscrow(ctx, creator.address, ref, "Released", creator.address, "claimed", open.mediation);
    if (locked === undefined) {
      skip("decrypt creator's balance after the claim", "the locked amount is unknown");
    } else {
      await expectBalanceRise(
        ctx,
        "decrypt creator's balance after the claim",
        creatorSdk,
        creator.address,
        before,
        locked,
      );
    }
  } else {
    skip("decrypt creator's balance after the claim", "nothing was claimed");
  }

  creatorSdk.reset();
  const endBalance = await ctx.provider.getBalance(creator.address);
  balanceLine = `the creator went from ${formatEther(startBalance)} to ${formatEther(endBalance)} ETH`;
}

// ----- Main ----------------------------------------------------------------------------------------------

function smokeMode(): "dry" | "full" {
  const raw = process.env.SMOKE_MODE?.trim() || "dry";
  if (raw !== "dry" && raw !== "full") throw new Error(`SMOKE_MODE must be "dry" or "full", not "${raw}".`);
  return raw;
}

function flag(name: string): boolean {
  return ["1", "true", "yes"].includes(process.env[name]?.trim().toLowerCase() ?? "");
}

function addressFromEnv(name: string, fallback: string): string {
  const raw = process.env[name]?.trim() || fallback;
  if (!raw) {
    throw new Error(
      `${name} is required: no deployment of this source is recorded yet (README.md, "Record the deployment").`,
    );
  }
  if (!isAddress(raw)) throw new Error(`${name} is not an address: ${raw}`);
  return getAddress(raw);
}

function amountFromEnv(decimals: number): bigint {
  const raw = process.env.SMOKE_AMOUNT?.trim() || "1";
  let amount: bigint;
  try {
    amount = parseUnits(raw, decimals);
  } catch {
    throw new Error(`SMOKE_AMOUNT must be a token amount with at most ${decimals} decimals, not "${raw}".`);
  }
  if (amount <= 0n || amount * MAX_LOCKS > MAX_UINT64) throw new Error(`SMOKE_AMOUNT is out of range: ${raw}`);
  return amount;
}

/** SMOKE_CLAIM: the todoRef of the lock a SMOKE_DISPUTE run left to a silent mediator. */
function claimRefFromEnv(): string | undefined {
  const raw = process.env.SMOKE_CLAIM?.trim();
  if (!raw) return undefined;
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new Error(`SMOKE_CLAIM must be a todoRef, 0x and 64 hex digits: ${raw}`);
  return raw;
}

function packageVersion(name: string, from?: string): string {
  try {
    const paths = from ? [dirname(require.resolve(`${from}/package.json`))] : undefined;
    const manifest = require.resolve(`${name}/package.json`, paths ? { paths } : undefined);
    return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
}

async function main() {
  const mode = smokeMode();
  if (network.name !== "sepolia") {
    throw new Error(`Refusing to run on "${network.name}". Run: npm run smoke:sepolia:dry`);
  }
  const claimRef = claimRefFromEnv();
  if (claimRef && mode !== "full") throw new Error("SMOKE_CLAIM sends the claim: run it with npm run smoke:sepolia");
  if (claimRef && (flag("SMOKE_REFUND") || flag("SMOKE_DISPUTE"))) {
    throw new Error("SMOKE_CLAIM runs only the claim: leave SMOKE_REFUND and SMOKE_DISPUTE unset.");
  }
  const rpcUrl = process.env.SEPOLIA_RPC_URL?.trim();
  if (!rpcUrl) throw new Error("SEPOLIA_RPC_URL is required.");
  keepSecret(rpcUrl);
  const escrowAddress = addressFromEnv("ESCROW_ADDRESS", DEFAULT_ESCROW);
  const provider = new JsonRpcProvider(rpcUrl, Number(SEPOLIA_CHAIN_ID), { staticNetwork: true });

  log(
    mode === "dry"
      ? "ConfidentialTodoEscrow smoke test, dry run: signs nothing, sends nothing"
      : claimRef
        ? `ConfidentialTodoEscrow smoke test, claim of ${claimRef}: sends it from DEPLOYER_PRIVATE_KEY`
        : "ConfidentialTodoEscrow smoke test, full run: sends transactions from DEPLOYER_PRIVATE_KEY",
  );
  log(
    `@zama-fhe/sdk ${packageVersion("@zama-fhe/sdk")} (@fhevm/sdk ${packageVersion("@fhevm/sdk", "@zama-fhe/sdk")}), ` +
      `relayer ${sepoliaFhe.relayerUrl}`,
  );

  const onSepolia = await step("RPC serves Sepolia", async () => {
    const chainId = BigInt(await provider.send("eth_chainId", []));
    if (chainId !== SEPOLIA_CHAIN_ID) {
      throw new Error(`SEPOLIA_RPC_URL serves chain ${chainId}, not Sepolia (${SEPOLIA_CHAIN_ID}).`);
    }
    return { value: true, detail: `chain ${chainId}, block ${await provider.getBlockNumber()}` };
  });
  if (!onSepolia) return;

  const found = await step("escrow and token", async () => {
    if ((await provider.getCode(escrowAddress)) === "0x") throw new Error(`There is no contract at ${escrowAddress}.`);
    const escrow = ConfidentialTodoEscrow__factory.connect(escrowAddress, provider);
    const [tokenAddress, protocolId] = await Promise.all([escrow.token(), escrow.confidentialProtocolId()]);
    if (protocolId !== ZAMA_TESTNET_PROTOCOL_ID) {
      throw new Error(`confidentialProtocolId() is ${protocolId}, not ${ZAMA_TESTNET_PROTOCOL_ID}.`);
    }
    const token = new Contract(tokenAddress, TOKEN_ABI, provider);
    const [name, symbol, decimals, rate, underlyingAddress, paused, observers, escrowBlocked] = await Promise.all([
      token.name(),
      token.symbol(),
      token.decimals(),
      token.rate(),
      token.underlying(),
      token.paused(),
      token.observers(),
      token.isBlocked(escrowAddress),
    ]);
    const underlying = new Contract(underlyingAddress, UNDERLYING_ABI, provider);
    const [underlyingName, underlyingSymbol, underlyingDecimals, mintCapTokens] = await Promise.all([
      underlying.name(),
      underlying.symbol(),
      underlying.decimals(),
      underlying.MAX_MINT_AMOUNT_TOKENS(),
    ]);
    if (paused) throw new Error(`${symbol} is paused: wraps, transfers and so locks revert.`);
    if (escrowBlocked) throw new Error(`${symbol} blocks the escrow.`);
    return {
      value: {
        escrow,
        tokenAddress: getAddress(tokenAddress),
        token,
        symbol: String(symbol),
        decimals: Number(decimals),
        rate: BigInt(rate),
        underlyingAddress: getAddress(underlyingAddress),
        underlying,
        underlyingSymbol: String(underlyingSymbol),
        underlyingDecimals: Number(underlyingDecimals),
        mintCap: BigInt(mintCapTokens) * 10n ** BigInt(underlyingDecimals),
      },
      detail: [
        `escrow ${escrowAddress}`,
        `token ${tokenAddress}, ${name} (${symbol}), ${decimals} decimals, rate ${rate}, not paused, ` +
          `observers: ${observers.length ? observers.join(", ") : "none"}`,
        `underlying ${underlyingAddress}, ${underlyingName} (${underlyingSymbol}), ${underlyingDecimals} decimals, ` +
          `public mint of up to ${mintCapTokens} a call`,
      ],
    };
  });
  if (!found) return;

  const ctx: Context = {
    ...found,
    provider,
    rpcUrl,
    debug: flag("SMOKE_DEBUG"),
    refund: flag("SMOKE_REFUND"),
    dispute: flag("SMOKE_DISPUTE"),
    runLabel: `smoke-${Math.floor(Date.now() / 1000)}`,
    escrowAddress,
    amount: amountFromEnv(found.decimals),
  };
  if (mode === "dry") {
    await dryRun(ctx);
  } else if (claimRef) {
    await claimRun(ctx, claimRef);
  } else {
    await fullRun(ctx);
  }
}

function summary(stopped: boolean): number {
  if (rows.length > 0) {
    const width = Math.max(4, ...rows.map((row) => row.step.length));
    log(`\n${"step".padEnd(width)}  result      time  attempts        gas  transaction`);
    for (const row of rows) {
      const time = row.ms === undefined ? "" : seconds(row.ms);
      const attempts = row.attempts === undefined ? "" : `${row.attempts}/${RELAYER_ATTEMPTS}`;
      const used = row.tx ? gasUsed.get(row.tx) : undefined;
      const gas = used === undefined ? "" : used.toLocaleString("en-US");
      const tx = row.tx ? `${ETHERSCAN_TX}${row.tx}` : "";
      const line =
        `${row.step.padEnd(width)}  ${row.outcome.padEnd(6)}  ${time.padStart(8)}  ${attempts.padEnd(8)}  ` +
        `${gas.padStart(9)}  ${tx}`;
      log(line.trimEnd());
    }
  }
  if (mined > 0 || balanceLine) {
    const count = `${mined} transaction${mined === 1 ? "" : "s"}`;
    log(`\nspent ${formatEther(spentWei)} ETH in ${count}${balanceLine ? `; ${balanceLine}` : ""}`);
  }
  if (nextSteps.length > 0) log(`\n${nextSteps.join("\n")}`);
  const failed = rows.filter((row) => row.outcome === "FAIL").length;
  const skipped = rows.filter((row) => row.outcome === "skip").length;
  const passed = rows.length - failed - skipped;
  if (failed > 0 || stopped || unexpectedErrors > 0) {
    const problems = [
      failed > 0 ? `${failed} of ${rows.length} steps failed` : "",
      stopped ? "the run stopped early" : "",
      unexpectedErrors > 0 ? `${unexpectedErrors} unexpected error${unexpectedErrors === 1 ? "" : "s"}` : "",
    ];
    log(`\nFAILED: ${problems.filter(Boolean).join(", ")}`);
    return 1;
  }
  log(`\npassed: ${passed} steps ok${skipped > 0 ? `, ${skipped} skipped` : ""}`);
  return 0;
}

process.on("unhandledRejection", (reason) => {
  unexpectedErrors += 1;
  log(`  unexpected error outside the steps: ${describe(reason)}`);
});

main()
  .then(
    () => summary(false),
    (error: unknown) => {
      log(`\nstopped: ${describe(error)}`);
      return summary(true);
    },
  )
  .then((code) => {
    // The TFHE worker threads @fhevm/sdk starts outlive ZamaSDK.terminate() and would keep Node running,
    // so exit once stdout is flushed.
    process.exitCode = code;
    process.stdout.write("", () => process.exit(code));
  });
