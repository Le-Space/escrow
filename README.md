# ConfidentialTodoEscrow

The escrow half of [de2do](https://github.com/NiKrause/de2do), with the amount kept confidential by
Zama FHEVM ([NiKrause/simple-todo#378](https://github.com/NiKrause/simple-todo/issues/378), part of
the `escrow01` chapter, [NiKrause/simple-todo#382](https://github.com/NiKrause/simple-todo/issues/382),
from before the repository moved to Le-Space). Alice locks a budget for a
todo she delegated to Bob, and releases it when he is done, or takes it back after a deadline. If she
names a mediator, Bob can contest instead of waiting, and the mediator decides: all to Bob or all back
to Alice. The budget is an ERC-7984 confidential token, such as Zama's cUSDT, and its amount stays encrypted:
Alice, Bob and, if Alice names one for that lock, an auditor can decrypt it, nobody else (with one
token-side exception, see [Who can decrypt](#who-can-decrypt)).

The contracts lived in `apps/escrow01/contracts` of
[Le-Space/simple-todo](https://github.com/Le-Space/simple-todo) and moved here on 2026-12-22, with
their history. The app, its docs and the demo deployment on Sepolia stay in that chapter for now.

```sh
git clone https://github.com/Le-Space/escrow.git
cd escrow
npm ci          # Node 22 or later, not pnpm (see Why npm)
npm test        # FHEVM mock mode, no network
npm run typecheck
```

The same three commands run on every pull request and on `main`
([`.github/workflows/contracts.yml`](.github/workflows/contracts.yml)), with no key and no secret.

Deploying, verifying and smoke-testing on Sepolia: see the [Sepolia runbook](#sepolia-runbook). Running
the escrow against the cUSDC deployed on Ethereum mainnet, on a local copy of mainnet with no key: see
[Mainnet fork run](#mainnet-fork-run).

## The contract

[`src/ConfidentialTodoEscrow.sol`](src/ConfidentialTodoEscrow.sol) inherits `ZamaEthereumConfig`, so
it finds the FHEVM host contracts by chain id (Ethereum, Sepolia, local Hardhat).

| Function | Who | What |
| --- | --- | --- |
| `constructor(IERC7984 token)` | deployer | Reverts unless `token` declares ERC-7984 through ERC-165, in the interface of OpenZeppelin's confidential contracts 0.5 (`0x4958f2a4`) or 0.6 (`0x2f40018a`). The token is immutable. |
| `lock(bytes32 todoRef, address beneficiary, externalEuint64 encAmount, bytes inputProof, uint64 deadline, address auditor, address mediator, uint32 mediatorPeriod)` | creator | Pulls the amount from the caller with `confidentialTransferFrom` and stores the handle of what actually arrived. `auditor` may decrypt it too; `mediator` decides a contest within `mediatorPeriod` seconds, 7 to 90 days. The zero address names nobody, with a period of 0. |
| `release(bytes32 todoRef)` | creator | Sends the locked amount to the beneficiary with `confidentialTransfer`. Any time while the escrow holds it, also during a dispute, which ends it. |
| `refund(bytes32 todoRef)` | creator | Sends it back to the creator, from the first block after `deadline`; not while contested. |
| `contest(address creator, bytes32 todoRef)` | beneficiary | Only with a mediator, once, until `deadline`. Stops the refund and starts the mediator's period. |
| `resolve(address creator, bytes32 todoRef, bool toBeneficiary)` | mediator | Everything to the beneficiary or everything back to the creator, while contested and until `decideBy`. |
| `claim(address creator, bytes32 todoRef)` | beneficiary | Pays the beneficiary from the first block after `decideBy`, when the mediator has not decided. |
| `escrowOf(address creator, bytes32 todoRef)` | anyone | `(beneficiary, deadline, status, amount, auditor, mediator, mediatorPeriod, decideBy)`; `amount` is a handle, `auditor` and `mediator` the zero address when the creator named nobody, `decideBy` 0 until a contest. |

Events `Locked(creator, todoRef, beneficiary, deadline, auditor, mediator, mediatorPeriod)`,
`Released(creator, todoRef, beneficiary)`, `Refunded(creator, todoRef)`, `Contested(creator, todoRef,
decideBy)` and `Resolved(creator, todoRef, mediator, toBeneficiary)` carry no amounts and no amount
handles. `Released` marks every payment to the beneficiary and `Refunded` every payment back to the
creator, whoever made it; `Resolved` comes right before one of them when the mediator decided. There is
no owner and, for now, no fee.

A lock, as a client does it:

1. Hold the budget in the confidential token already. Wrapping USDT into Test-cUSDT, and unwrapping,
   reveals the amount at that boundary, so do not wrap right before locking.
2. `token.setOperator(escrow, now + 10 minutes)`. The escrow only ever pulls from `msg.sender`, so
   nobody else can spend this approval through it, but it should lapse soon anyway.
3. Encrypt the amount for the escrow and the creator, `createEncryptedInput(escrow, creator)`, and
   call `lock`. The escrow verifies the proof itself (`FHE.fromExternal`), grants the token a
   transient ACL allowance on the result and calls the token's `confidentialTransferFrom(from, to,
   externalEuint64, bytes)` with that handle and an empty proof (see
   [Which token calls](#which-token-calls)). Forwarding the external handle and proof to the token
   instead fails: the token checks
   the proof for (token, escrow), not for (escrow, creator). Encrypting for (token, escrow) to make
   that work drops the creator from the proof, so anyone could replay it. The tests show both.
4. Decrypt the stored amount. An ERC-7984 transfer from a balance that is too low does not revert;
   it moves an encrypted 0, and the escrow stores that 0. On-chain the two look the same.
5. `release(todoRef)` when the todo is done, or `refund(todoRef)` after the deadline. Both are
   one-shot: a closed escrow cannot be released, refunded or locked again. With a mediator, the
   beneficiary may contest first; see [Dispute](#dispute).

With an empty `inputProof`, `FHE.fromExternal` takes `encAmount` as an existing handle, provided the
caller may use it; the escrow must be allowed on it too. In practice that lets a creator lock the
amount of an earlier escrow again without re-encrypting it. Nobody can lock with a handle they have
no access to. A creator can also lock their whole balance this way, once they have allowed the escrow
on its handle (`ACL.allow(handle, escrow)`); the [mainnet fork run](#mainnet-fork-run) does exactly that.
A zero handle without a proof locks an encrypted 0.

### Which token calls

ERC-7984 has had two kinds of transfer: one that takes an encrypted input and its proof, and one that
takes a bare handle the caller may use. The escrow calls only the first kind, `confidentialTransferFrom(from,
to, externalEuint64, bytes)` in `lock` and `confidentialTransfer(to, externalEuint64, bytes)` in
`release` and `refund`, and passes the handle it holds with an empty proof. The token's own
`FHE.fromExternal` then takes the handle as it is, provided the escrow may use it, and the escrow grants
the token a transient allowance to compute with it, as before.

The reason is the token's owner. OpenZeppelin removed the bare-handle transfers after 0.5.3
([#367](https://github.com/OpenZeppelin/openzeppelin-confidential-contracts/pull/367), merged on
2026-11-20, released in 0.6.0-rc.0 on 2026-12-22), and its new interface documents an existing handle
with an empty proof as the way to move it. Mainnet's cUSDC is a proxy whose owner can replace the
implementation, while this escrow cannot be upgraded: an escrow that called the bare-handle transfers
would strand every running lock the day the token dropped them. The implementation behind cUSDC on
2026-12-23 (`0x2ABad2203Eba104b52cf040cCcFA100Df15687F8`) has both kinds.

The tests run the escrow against two tokens: OpenZeppelin's ERC-7984 wrapper 0.5.3, the interface of
today's cUSDC, and 0.6.0-rc.0, which has no bare-handle transfers and gives each operator an encrypted
spending limit (OpenZeppelin's [#445](https://github.com/OpenZeppelin/openzeppelin-confidential-contracts/pull/445)).
Under 0.6.0-rc.0 a lock above the operator's limit moves an encrypted 0, like an underfunded one. The
client's `setOperator` call is what changes there: it takes a limit and a proof, and the two-argument
form is gone. A 0.6 token also reports a new ERC-165 id, `0x2f40018a` instead of `0x4958f2a4`, so the
constructor accepts either; without that, a new escrow could not be deployed for a token upgraded to
0.6. An escrow already deployed checks nothing after its constructor.

### Dispute

A creator who names a mediator at lock gives the beneficiary a way to act when she does not release:

1. Until the lock's deadline, the beneficiary may `contest`. That stops the refund. The mediator now
   has `mediatorPeriod` to decide, counted from the contest; `decideBy` in `escrowOf` and the
   `Contested` event say until when.
2. The mediator calls `resolve` with one of two outcomes: everything to the beneficiary, or everything
   back to the creator. There is no split. Parties who agree on one settle outside the contract.
3. If the mediator has not decided by `decideBy`, the beneficiary may `claim` the amount. The creator
   chose the mediator and bears its silence. This holds even if the work was never delivered.
4. The creator may still `release` at any time during the dispute, which ends it.

Without a mediator an escrow cannot be contested; otherwise contesting alone would pay the
beneficiary once the period ran out. The mediator is named by the parties: an account, a Safe or
another contract. Neither party can be the mediator, and who else is behind the address the contract
does not check. The period is chosen per lock, between 7 and 90 days (`MIN_MEDIATOR_PERIOD`,
`MAX_MEDIATOR_PERIOD`): shorter leaves no time to hear both sides, longer keeps the beneficiary
waiting. The mediator gets no access to the amount; a creator who wants it to read along names it as
auditor too. Mediator, period, the contest and the outcome are all public.

### `todoRef`

Compute it off-chain as a salted hash, e.g. `keccak256(abi.encode(todoId, salt))` with 32 random
bytes of salt kept with the todo and shared with the beneficiary. A plain todo id would let anyone
who knows it find the escrow. Escrows are keyed by creator and `todoRef` together: that is what makes
`release` and `refund` creator-only (`contest`, `resolve` and `claim` take the creator as an argument
and check their caller against the escrow), and why nobody can block a creator's reference by locking
under it first. Each reference is used once per creator; after a release or refund, lock under a new salt.

### Who can decrypt

The stored amount is allowed to the escrow itself, the creator, the beneficiary and the auditor the
creator named in `lock`, if any. The token keeps its own access to handles it returned
(OpenZeppelin's `ERC7984` does that), which it needs to compute with them. Nobody else can decrypt,
and the amount stays decryptable by them after a release or refund, as the record of what was
locked.

The auditor belongs to one lock. An auditor named on one escrow cannot read another's amount, and
the zero address names nobody, so then only the two parties can. The ACL cannot take a permission
back: once named, an auditor can read that amount for as long as the ciphertext exists, and cannot be
changed or removed. Its address is public, in the `Locked` event and in `escrowOf`, so the
beneficiary can see who it is before starting the work. A mediator is not an auditor: naming one grants
it nothing on the amount. The contract has no auditor of its own. The
Sepolia deployment of 2026-09-16 still runs the earlier source, which took one auditor in its
constructor and allowed it every amount ever locked there.

One exception depends on the token. Zama's cUSDTMock (`ConfidentialWrapper`) lets its owner add
observers, and grants each one a wildcard user-decryption delegation over the handles the token may
use, which includes every amount this escrow stores. `observers()` was empty on 2026-09-16; the
smoke test prints it.

Users are expected to read through Zama's delegated user decryption: the passkey account delegates
to a session key with `ACL.delegateForUserDecryption(delegate, contractAddress, expirationDate)`.
Delegations are per contract, and the numbers live under two: balances under the token, locked
amounts under the escrow. So a user delegates for both. Sepolia's ACL (v0.4.0) also accepts a
wildcard contract address, which would let the session key read the account's handles under every
contract, more than this needs. The mock ACL used in tests (v0.2.0) has no wildcard and still
requires an expiry at least one hour ahead; use at least an hour to keep one code path for both.
Each (delegator, delegate, contract) can be delegated or revoked once per block.

User operations bundled into one transaction (an ERC-4337 bundle, a batched call) share its state:

- ACL transient allowances survive from one operation to the next until someone calls
  `ACL.cleanTransientStorage()`, which anyone may, for instance a smart account at the end of each
  operation. The allowances stay bound to the account they were granted to, and the escrow never
  takes a handle its caller may not use, so leftovers from one user's lock do not help the next.
- The per-transaction HCU budget is shared, and `cleanTransientStorage()` does not reset it
  (`HCULimit` counts in its own transient storage). Sepolia allows 20,000,000 HCU per transaction
  and a depth of 5,000,000; a lock or a release uses about 586,000.

### What stays public

- Who locks, for whom, with which auditor and mediator, when, the deadline, the mediator's period,
  whether the escrow was contested, until when the mediator may decide, how it ended, which function
  was called and the todo reference.
- The amount at the boundary where USDT is wrapped into or unwrapped out of the confidential token.
- Without a mediator nothing forces a release: it stays the creator's decision, and the beneficiary
  has no on-chain claim, as in de2do. With one, the beneficiary's claim comes only from the mediator's
  silence after a contest.
- Decryption trusts Zama's threshold KMS.

## Toolchain

| Package | Version |
| --- | --- |
| `hardhat` | 2.28.6 (solc 0.8.27, EVM `cancun`) |
| `@fhevm/hardhat-plugin`, `@fhevm/mock-utils` | 0.4.2 |
| `@fhevm/solidity` | 0.11.1 |
| `@openzeppelin/confidential-contracts` | 0.5.3 |
| `@openzeppelin/confidential-contracts-next` | 0.6.0-rc.0 (npm alias), for the tests' second token only |
| `@openzeppelin/contracts` | 5.6.1 |
| `@zama-fhe/relayer-sdk` | 0.4.1, the exact peer the plugin and `@fhevm/mock-utils` require |
| `@zama-fhe/sdk` | 3.6.0 (on `@fhevm/sdk` 0.13.2), for the smoke test |
| `ethers` | 6.16.0 |

Checked on 2026-09-16. Sepolia runs the host contracts of FHEVM v0.13: `getVersion()` returns ACL
v0.4.0, FHEVMExecutor v0.4.0, KMSVerifier v0.3.0, InputVerifier v0.2.0 and HCULimit v0.3.0, the
versions tagged v0.13.x in `zama-ai/fhevm`. The matching library, `@fhevm/solidity` 0.13.3, is
what nothing else supports yet: the Hardhat plugin 0.4.2 wants `^0.11.1`, OpenZeppelin's
confidential contracts 0.5.3 want exactly 0.11.1, and forge-fhevm pins 0.11.1 as well. Zama's
`fhevm-hardhat-template` and OpenZeppelin's own CI both resolve the plugin, library, relayer SDK and
Hardhat versions above.

So the project uses 0.11.1, the version its tools and OpenZeppelin's contracts were built and tested
with, after checking that it works against what Sepolia runs today:

- `ZamaConfig.sol` has the same Sepolia (and mainnet and local) addresses in 0.11.1 and 0.13.3:
  ACL `0xf0Ffdc93b7E186bC2f8CB3dAA75D86d1930A433D`, FHEVMExecutor
  `0x92C920834Ec8941d2C77D188936E1f7A6f49c127`, KMSVerifier
  `0xbE0E383937d564D7FF0BC3b46c51f0bF8d5C311A`, as on docs.zama.org.
- From 0.11.1 to 0.13.3 the executor interface only gains `fheSum` and `fheIsIn` (`FHE.sum`,
  `FHE.isIn`), and the KMS verifier interface changes a signer lookup that 0.11.1 declares but never
  calls. Every host function 0.11.1 calls is still declared in 0.13.3. The escrow's bytecode calls
  `verifyInput`, `trivialEncrypt`, `allow`, `allowTransient` and `isAllowed`; all five selectors are
  in the implementations deployed on Sepolia.
- The mock prices the FHE operations of a lock and a release (in the token) exactly like Sepolia's
  HCULimit and enforces the same per-transaction limits, so the HCU figures from the tests carry over.

Forcing 0.13.3 would break the peer ranges of the plugin and of OpenZeppelin for what 0.13 adds
(`FHE.sum`, `FHE.isIn`, Polygon configurations, a context-aware KMS signature check), none of which
this contract uses, and the mock host contracts the plugin deploys could not run `sum` or `isIn`
anyway. Foundry through forge-fhevm pins 0.11.1 too, has no tagged release, and would move the
tests away from the TypeScript SDK the app will use. Move to 0.13 when the plugin
(`zama-ai/fhevm-mocks` has a `release/0.13.x` branch) and OpenZeppelin release against it, all
together.

### Why npm

Zama's template and the plugin's instructions use npm, and the lockfile is npm's
`package-lock.json`. `.gitignore` refuses a pnpm or yarn lockfile, so a second one cannot creep in.

npm also suited the project's first home: in simple-todo it sat inside a pnpm workspace without
being one of its packages, and npm ignores the workspace file where pnpm would have needed
`--ignore-workspace`.

### Why `@zama-fhe/sdk`

The smoke test reaches Sepolia's relayer through `@zama-fhe/sdk` 3.6.0 (released 2026-09-11) and its
Node transport. Zama's documentation calls it the default SDK and `@zama-fhe/relayer-sdk` the legacy
one, and the `@fhevm/sdk` 0.13.2 it builds on is the v0.13 line Sepolia runs. It installs next to the
plugin's `@zama-fhe/relayer-sdk` 0.4.1. The latest relayer SDK, 0.4.4, would replace that exact peer
(npm: `ERESOLVE overriding peer dependency`). Both encrypted an amount through Sepolia's relayer on
2026-09-16, `@zama-fhe/sdk` in 9 to 14 s and relayer-sdk 0.4.4 in 19 s, start-up included. The TFHE
worker threads `@fhevm/sdk` starts for encryption outlive `ZamaSDK.terminate()` and keep Node running,
so the script exits explicitly.

## Sepolia runbook

In this order, all in the repository root: [prerequisites](#prerequisites), [`.env`](#env),
[deploy](#deploy), [record the deployment](#record-the-deployment),
[verify the source](#verify-the-source), [smoke test](#smoke-test), and for the next deployment the
[redeploy checklist](#redeploy-checklist).

### Prerequisites

- Node 22 or later, and `npm ci` in the repository root (not pnpm, see [Why npm](#why-npm)).
- A Sepolia JSON-RPC endpoint.
- A throwaway key that holds Sepolia ETH and nothing else. The deployment of 2027-01-01 used
  9,943,746 gas and a full smoke run with a refund 8.5 M, under the gas rules Sepolia runs since
  Glamsterdam (see [Cost](#cost)). The dry smoke run and Sourcify need no key; Etherscan needs an API
  key.
- `npm test` and `npm run typecheck` pass on the commit you deploy.

### `.env`

Copy `.env.example` to `.env` in this directory (git ignores it) and fill it in, or export the same
variables in the shell, which wins. Because the key can live in that file, whoever holds it can fill
it in and someone else can run the scripts without seeing it. No script prints a key; the smoke test
also keeps the RPC URL out of its output.

| Variable | Read by | |
| --- | --- | --- |
| `SEPOLIA_RPC_URL` | every Sepolia script | Any Sepolia JSON-RPC endpoint. |
| `MAINNET_RPC_URL` | every mainnet script, `fork:mainnet` | Any mainnet JSON-RPC endpoint. |
| `DEPLOYER_PRIVATE_KEY` | `deploy:sepolia`, `smoke:sepolia` | The deployer, and the creator in the full smoke run. Never read on mainnet. |
| `DEPLOYER_ADDRESS` | `deploy:prepare:*` | The Ledger account that sends a [deployment from a Ledger](#deploy-with-a-ledger): an address, not a key. |
| `DEPLOYER_LEDGER_PATH` | `deploy:prepare:*` | Optional, Ledger Live's first account `m/44'/60'/0'/0/0` by default. |
| `ESCROW_TOKEN` | `deploy:sepolia`, `deploy:prepare:*`, `check:*` | Optional, defaults to cUSDTMock on Sepolia and cUSDC on mainnet. |
| `ETHERSCAN_API_KEY` | `verify:etherscan`, `verify:etherscan:*` | |

Per run, on the command line: `ESCROW_ADDRESS` and `ESCROW_DEPLOY_TX` for the verify scripts, and
`ESCROW_ADDRESS`, `SMOKE_AMOUNT`, `SMOKE_REFUND`, `SMOKE_DISPUTE`, `SMOKE_CLAIM` and `SMOKE_DEBUG` for the
[smoke test](#smoke-test).
Without `ESCROW_ADDRESS` the smoke test drives the deployment recorded below (`DEFAULT_ESCROW`).

### Deploy

```sh
npm run deploy:sepolia
```

[`scripts/deploy-sepolia.ts`](scripts/deploy-sepolia.ts) refuses any other network, checks that the
token is a contract, estimates the deployment first so a non-ERC-7984 token fails before any gas is
spent, waits for two confirmations, checks `confidentialProtocolId()`, and prints
the escrow's address and block and the two commands that verify its source. The default token is
Zama's cUSDTMock, `0x4E7B06D78965594eB5EF5414c357ca21E1554491` (6 decimals, rate 1, over USDTMock
`0xa7dA08FafDC9097Cc0E7D4f113A61e31d7e8e9b0`, whose `mint` anyone may call, up to 1,000,000 tokens a
call).

To deploy from a Ledger instead, as on mainnet, see [Deploy with a Ledger](#deploy-with-a-ledger).

### Record the deployment

Copy what the deployment printed into this table, and the address into `DEFAULT_ESCROW` in
[`scripts/smoke-sepolia.ts`](scripts/smoke-sepolia.ts). `ESCROW_ADDRESS=... ESCROW_DEPLOY_TX=... npm run
check:sepolia` compares the deployment with this directory's build and prints the rows.

| | |
| --- | --- |
| Escrow | [`0xe0B14C4C88AE91f7c095123b2f236Aa78962DECC`](https://sepolia.etherscan.io/address/0xe0B14C4C88AE91f7c095123b2f236Aa78962DECC) |
| Deployed | 2027-01-01, block 12453668, [transaction](https://sepolia.etherscan.io/tx/0x8976253cf8d47c24b05df7bf220f95bbe3d6af0dea04aff15fbce51c89c94a08), 9,943,746 gas, from commit `ebb3a26` |
| Token | cUSDTMock `0x4E7B06D78965594eB5EF5414c357ca21E1554491` |
| Source | Verified on [Etherscan](https://sepolia.etherscan.io/address/0xe0B14C4C88AE91f7c095123b2f236Aa78962DECC#code) and [Sourcify](https://repo.sourcify.dev/11155111/0xe0B14C4C88AE91f7c095123b2f236Aa78962DECC) (2027-01-01, see [Verify the source](#verify-the-source)) |

The deployment's input is this directory's creation code at commit `ebb3a26` followed by the token's
address, byte for byte, and its runtime code (6,065 bytes, solc 0.8.27) matches that build outside the
five immutable slots that hold the token. Sourcify reports `match` for creation and runtime code.
`exact_match` is out of reach, because the build sets `bytecodeHash: "none"` and the bytecode
therefore carries no metadata hash to compare.

It used 9,943,746 gas, where the same deployment on the [mainnet fork](#mainnet-fork-run) used
1,456,674. Sepolia has run Glamsterdam since 2026-10-06, and its
[EIP-8037](https://eips.ethereum.org/EIPS/eip-8037) prices new state at 1,530 gas a byte: a byte of
code costs 1,530 instead of 200, a new account 183,600 instead of 32,000, a new storage slot 97,920
instead of 20,000. Of the 9,943,746, the 6,065 bytes of code take 9,279,450, the new account 183,600,
and the three slots in which the FHE library keeps the addresses of Zama's ACL, coprocessor and KMS
verifier 293,760; 186,936 are execution. Mainnet still runs the old rules;
[ethereum.org](https://ethereum.org/roadmap/glamsterdam/) names 2027-01-26 for Glamsterdam there, not
confirmed (page of 2026-12-22).

#### Earlier deployment, 2026-09-16

| | |
| --- | --- |
| Escrow | [`0x6Ee3Fa9d3aEdaAD189F5DeA9d859605c9D743429`](https://sepolia.etherscan.io/address/0x6Ee3Fa9d3aEdaAD189F5DeA9d859605c9D743429) |
| Deployed | 2026-09-16, block 11716748, [transaction](https://sepolia.etherscan.io/tx/0xaa01bc53d37c2fdb970ce663c004f58bb5b9ae90571979c24acdfbf3d81cbd60), 950,017 gas |
| Token | cUSDTMock `0x4E7B06D78965594eB5EF5414c357ca21E1554491` |
| Auditor | `0xd81Ad65eF9DdBC6Cf1A81FF2EF21B372EFBf4621`, the deployer's own address, fixed in the constructor of that earlier source for every lock. |
| Source | Verified on [Etherscan](https://sepolia.etherscan.io/address/0x6Ee3Fa9d3aEdaAD189F5DeA9d859605c9D743429#code) and [Sourcify](https://repo.sourcify.dev/11155111/0x6Ee3Fa9d3aEdaAD189F5DeA9d859605c9D743429), and shown as verified on [Blockscout](https://eth-sepolia.blockscout.com/address/0x6Ee3Fa9d3aEdaAD189F5DeA9d859605c9D743429?tab=contract) (2026-09-16, see [Verify the source](#verify-the-source)) |

It runs the contract as of commit `5619536`, before three changes: the escrow moved to the token's
transfers that take an input proof ([Which token calls](#which-token-calls)), the auditor moved
from the constructor to `lock` ([Who can decrypt](#who-can-decrypt)), and a lock may name a mediator
([Dispute](#dispute)). It still calls the bare-handle transfers, which cUSDTMock has, allows one
auditor every amount and has no dispute, and the scripts of this directory cannot call its `lock`.
The escrow01 demo in [Le-Space/simple-todo](https://github.com/Le-Space/simple-todo) still uses it.

Its runtime code matched the build of that commit (solc 0.8.27) byte for byte outside the seven
immutable slots, which hold the token (five) and the auditor (two). Sourcify reports `match` for
creation and runtime code, and Blockscout imported Sourcify's result without a separate submission.

### Verify the source

Both scripts publish the source of this directory's build, so compile the commit that was deployed.
Neither signs anything, and the deployment prints both commands with its address filled in.

- **Sourcify**, no key needed:
  `ESCROW_ADDRESS=0x... ESCROW_DEPLOY_TX=0x... npm run verify:sourcify`.
  [`scripts/verify-sourcify.ts`](scripts/verify-sourcify.ts) uses Sourcify's API v2. Blockscout picks
  up the result from Sourcify.
- **Etherscan**, with `ETHERSCAN_API_KEY` in `.env` (it is never printed):
  `ESCROW_ADDRESS=0x... npm run verify:etherscan`.
  [`scripts/verify-etherscan.ts`](scripts/verify-etherscan.ts) submits the full standard JSON input and
  reads the constructor argument, the token, from the escrow. The deployment of 2026-09-16 took an
  auditor too; verify it with the script of commit `5619536`.

`npx hardhat verify` works for neither here. hardhat-verify 2.1.3, its last release for Hardhat 2,
calls Sourcify endpoints that Sourcify has removed. On Etherscan it first submits a minimal input,
the escrow and its imports only. Etherscan refused that for this deployment ("Compiled contract
deployment bytecode does NOT match"), and hardhat-verify stopped there instead of retrying with the
full input, which also holds the two mocks compiled in the same build.

### Smoke test

[`scripts/smoke-sepolia.ts`](scripts/smoke-sepolia.ts) runs the deployment against Zama's live relayer
and KMS, through `@zama-fhe/sdk` (see [Why `@zama-fhe/sdk`](#why-zama-fhesdk)). It expects the
escrow's token to be cUSDTMock. Every relayer call, encryption or decryption, gets three attempts,
10 s and 30 s apart, and each failed attempt is logged with the SDK's own message; transactions are
not retried. Each step prints `ok`, `FAILED` or `skipped` as it runs. The run ends with a table of
step, result, time, relayer attempts, gas and Etherscan link, and exits with 1 if any step failed.

Every step of both modes, explained simply and technically with the transactions of the full run of
2026-09-16, is in the chapter's
[docs/smoke-test.md](https://github.com/Le-Space/simple-todo/blob/main/apps/escrow01/docs/smoke-test.md).
What the test does not cover, whom the escrow trusts and what is still open is in its
[docs/security.md](https://github.com/Le-Space/simple-todo/blob/main/apps/escrow01/docs/security.md).
Both describe the Sepolia demo and stay in simple-todo for now.

#### Dry run

```sh
npm run smoke:sepolia:dry
```

It needs only `SEPOLIA_RPC_URL`: it does not read the key, signs nothing and sends nothing. It

1. checks that the RPC serves chain 11155111;
2. reads the escrow's code, `token()` and `confidentialProtocolId()`, and the token's
   metadata, `rate()`, `underlying()`, `paused()`, `observers()` and the USDTMock mint cap;
3. encrypts `SMOKE_AMOUNT` (default 1 cUSDTMock) for the escrow and a random address through the
   relayer;
4. simulates the lock with that input (`eth_call` from the random address). It must revert with
   `ERC7984UnauthorizedSpender(random address, escrow)`: the escrow verified the input proof and called
   the token, which only lacks the operator approval. `InvalidSigner(address)` would mean Sepolia's
   InputVerifier refused the proof;
5. public-decrypts the newest amount cUSDTMock published for an unwrap (from its `UnwrapRequested`
   events), which goes through the same relayer and KMS as a user decryption;
6. prints the plan of the full run with its estimated cost.

The end of a dry run on 2026-09-16:

```text
step                                                result      time  attempts  transaction
RPC serves Sepolia                                  ok         0.8 s
escrow and token                                    ok         0.2 s
encrypt 1.0 cUSDTMock for (escrow, random address)  ok        13.6 s  1/3
simulate the lock (eth_call)                        ok         0.3 s
public decrypt (relayer and KMS)                    ok         2.3 s  1/3

passed: 5 steps ok
```

In three dry runs on 2026-09-16 the encryption took 10.0 to 13.6 s, counting the SDK's start-up, the
proof it builds locally and the relayer round trip, and the public decryption took 2.3 s each time;
the whole command took about 25 s, compilation included. A dry run cannot time a user decryption: that needs
an account with an ACL grant on the handle, which only the full run creates.

#### Full run

```sh
npm run smoke:sepolia                             # SMOKE_AMOUNT=1 by default
SMOKE_REFUND=1 npm run smoke:sepolia              # also a refund, a few minutes longer
SMOKE_DISPUTE=1 npm run smoke:sepolia             # also two disputes, and a third for the claim
SMOKE_CLAIM=0x<todoRef> npm run smoke:sepolia     # seven days later: only the claim
```

It needs `DEPLOYER_PRIVATE_KEY` with Sepolia ETH; that account is the creator. The locks of steps 3 to
7 name no auditor and no mediator, the default planned for the app's lock form. The beneficiary is a
wallet made in memory for the run, and its key is never printed. Without `SMOKE_DISPUTE` it only
signs decryption requests and needs no ETH.

| Step | What it does | Passes when |
| --- | --- | --- |
| 1. Fund | Decrypts the creator's cUSDTMock balance. Below `SMOKE_AMOUNT` (twice that with `SMOKE_REFUND`) it mints USDTMock, approves cUSDTMock (a non-zero allowance goes to 0 first, USDT's rule) and wraps. | The transactions are mined. |
| 2. Operator | `setOperator(escrow, now + 1 h)` | `isOperator(creator, escrow)` |
| 3. Lock | Encrypts `SMOKE_AMOUNT` for (escrow, creator) and locks it for the beneficiary under `keccak256(abi.encode("smoke-<timestamp>", salt))`, deadline in one day, no auditor, no mediator. | `Locked` is emitted. |
| 4. Check | `escrowOf`, then user decryption of the amount as creator and as beneficiary, each with its own EIP-712 permit. | Status `Locked`, no auditor, no mediator; both decrypt to `SMOKE_AMOUNT`. |
| 5. Shortfall | Locks 2^64 - 1, more than any balance, under a second `todoRef`. | The lock goes through, and its amount decrypts to 0. |
| 6. Release | Releases the first lock; `escrowOf`; the beneficiary decrypts its cUSDTMock balance. | Status `Released`; the balance decrypts to `SMOKE_AMOUNT`. |
| 7. Refund | Only with `SMOKE_REFUND=1`: locks with a 90 s deadline, decrypts the lock and the creator's balance, waits for a block past the deadline, refunds. | Status `Refunded`; the balance rose by `SMOKE_AMOUNT`. |
| 8. Dispute | Only with `SMOKE_DISPUTE=1`: sends the beneficiary and a mediator made in memory ETH for their gas. Twice it locks `SMOKE_AMOUNT` with that mediator and 7 days to decide, the beneficiary contests, and the mediator decides, once for the beneficiary and once for the creator. A third lock pays the creator itself, under a mediator that is a random address: the creator contests it and nobody can decide it. | `Contested` with `decideBy` 7 days after the contest; after each decision `Resolved` and `Released` or `Refunded`, and the payee's balance rose by `SMOKE_AMOUNT`. The run ends by printing the command for step 9 and the time from which it works. |
| 9. Claim | A run of its own, `SMOKE_CLAIM=<todoRef>`, once the 7 days of the third lock are over: the creator claims it. It reads `escrowOf` first and sends nothing while the mediator may still decide. | Status `Released`; the creator's balance rose by the locked amount. |

The third lock of step 8 pays the creator itself so that the claim, seven days later, needs no key
but `DEPLOYER_PRIVATE_KEY`: the keys made in memory are gone by then. Its claim therefore pays into a
balance that exists already, as do both decisions, whose payees were paid before; the first payment to
an empty balance costs about 109,000 gas more under Glamsterdam (see the release and the refund of
2027-01-01). The refusals, a refund while contested, a claim too early and a decision too late, are
not sent on Sepolia; the Hardhat tests and the [mainnet fork run](#mainnet-fork-run) cover them. The
mediator of the first two disputes and the beneficiary keep the ETH they did not spend, and their keys
are gone when the run ends.

A transaction whose result is decrypted next waits for two confirmations first. A step whose input
failed is skipped. A good run ends with every step `ok`, relayer steps at `1/3` when the relayer
answered at once, the gas of each transaction from its receipt, then `spent ... ETH in N transactions;
the creator went from ... to ... ETH` and `passed: N steps ok, M skipped`. `ESCROW_ADDRESS` tests
another deployment, `SMOKE_AMOUNT` takes cUSDTMock with up to 6 decimals, and `SMOKE_DEBUG=1` adds the
SDK's diagnostics and `@fhevm/sdk`'s trace of every relayer request.

#### Full run of 2027-01-01

Against the deployment of that day, with `SMOKE_REFUND=1`: creator
`0xd81Ad65eF9DdBC6Cf1A81FF2EF21B372EFBf4621`, beneficiary `0xdd3A6149B5fBb639F9b51B9729B38C9FAB0962C3`
(made for the run), `SMOKE_AMOUNT` 1, `@zama-fhe/sdk` 3.6.0 on `@fhevm/sdk` 0.13.2. All 30 steps passed,
every relayer step on its first attempt. The creator held no cUSDTMock, so step 1 minted, approved and
wrapped 2.0. Times are the script's step times, slowed that morning by a local network that took 1 to
6 s to open a connection; gas is from the receipts, under Glamsterdam's rules.

| Step | Time | Transaction | Gas |
| --- | ---: | --- | ---: |
| mint 2.0 USDTMock | 30.3 s | [`0xb27cfe18…`](https://sepolia.etherscan.io/tx/0xb27cfe18f10d4e9f98ccb30ad83e1954817c848f40122847bccfe28b4f29c40b) | 140,980 |
| approve | 10.0 s | [`0x3986d34d…`](https://sepolia.etherscan.io/tx/0x3986d34ddb869f6a75f8fcc4e752c2890af745254e05b9d7cdbed7d11c076d52) | 128,620 |
| wrap into 2.0 cUSDTMock | 14.1 s | [`0x73b20b29…`](https://sepolia.etherscan.io/tx/0x73b20b2964aff7da8ec9226bfc119e8eb8ff874e10fd83457299e2bf67bf2aa3) | 817,112 |
| `setOperator(escrow, now + 1 h)` | 39.8 s | [`0xcce773ad…`](https://sepolia.etherscan.io/tx/0xcce773ad182a18b7f24df9e114f44031957b5dc25077f825d45a2ef46fb395cc) | 133,549 |
| encrypt 1.0 | 61.2 s | – | – |
| lock, 2 confirmations | 31.5 s | [`0x04442dd2…`](https://sepolia.etherscan.io/tx/0x04442dd22b8e08a3b226a482678f465b9db52eac4ab18de5d03ecf12377a8f3d), block 12453775 | 1,780,477 |
| decrypt the amount as creator, then as beneficiary | 6.9 s, 28.3 s | – | – |
| lock uint64 max (underfunded), decrypts to 0 | 22.7 s | [`0x2e4369f9…`](https://sepolia.etherscan.io/tx/0x2e4369f964fb4c4937ef5476eede3fc3e39e947a35a805525016d98e7cfe9241), block 12453781 | 1,674,044 |
| release; the beneficiary's balance decrypts to 1.0 | 31.3 s | [`0xe6668b61…`](https://sepolia.etherscan.io/tx/0xe6668b61a9cd94347e122d08862c3d12f3a6b7e0f59669a03aee212df10e9161), block 12453784 | 1,146,965 |
| lock with a 90 s deadline | 39.5 s | [`0x0995ba84…`](https://sepolia.etherscan.io/tx/0x0995ba84d1f4c62263af57140b97889c17c2a7fbfa5e7caf92d4d37a089495d5), block 12453788 | 1,674,020 |
| wait for a block past the deadline | 52.0 s | – | – |
| refund; the creator's balance goes from 0.0 to 1.0 | 32.6 s | [`0xb4bbdb1f…`](https://sepolia.etherscan.io/tx/0xb4bbdb1f41c78c274c69b11705a3a25021dcedb1143e0f57d69cb03ad9ddb3d4), block 12453795 | 1,038,202 |

The nine transactions used 8,533,969 gas and cost 0.000000102 ETH at a gas price near zero: the creator
went from 2.235391914859565045 to 2.235391812405110447 ETH. Each costs 2.2 to 2.8 times the gas of its
counterpart on 2026-09-16, and most of that is Sepolia's rules, not the contract: on the mainnet fork,
under the old rules, this source locks for 521,420 gas and pays out for 413,621 to 441,364. Every one of
these transactions creates storage slots, in the token's balances and in Zama's ACL, which records who
may use each new encrypted value, and a new slot now costs about 111,000 gas instead of about 22,000
(EIP-8037, plus 10,000 for the write under EIP-8038). The first lock cost about 106,000 more than the
later ones, because it also created the escrow's balance in the token, and the release about 109,000
more than the refund, because it paid a beneficiary whose balance was still empty.

#### Dispute run of 2027-01-02

With `SMOKE_DISPUTE=1`, against the same deployment and creator: beneficiary
`0xc1Ec5e5260727194e3ECD99415418845CFd4eE16` and mediator `0x731DE2228D8cA40cC5C7e8c08Eba2Ac55e18FAD7`,
both made for the run. 40 of 41 steps passed, every relayer step on its first attempt. Steps 1 to 6 used
within 12 gas of what they used on 2027-01-01, the lock 1,674,032 as the later locks then, except
`setOperator` at 35,629, which only renewed an approval that existed.

| Step | Transaction | Gas |
| --- | --- | ---: |
| ETH to the beneficiary, for two contests | [`0x762e95c5…`](https://sepolia.etherscan.io/tx/0x762e95c510b7e4b164cfadc9bb2adbc6f3d57446e3b9d4c58506ce84a2b88673) | 204,600 |
| ETH to the mediator, for two decisions | [`0x01ec16f0…`](https://sepolia.etherscan.io/tx/0x01ec16f0144a0a271c7a2edaec8cc78ef62843ca28d2295955482ae204af906c) | 204,600 |
| lock with the mediator | [`0x18ab7185…`](https://sepolia.etherscan.io/tx/0x18ab71852ada465756655842a60da7c132af3482c254c71671d27e134040bb01) | 1,784,698 |
| contest, by the beneficiary | [`0x70556fa8…`](https://sepolia.etherscan.io/tx/0x70556fa8049f7b33583b6f17b13e82cbe908f5314201a02bbf30039894f2cb96) | 46,123 |
| resolve for the beneficiary; its balance decrypts to 2.0, from 1.0 | [`0x449d7e1e…`](https://sepolia.etherscan.io/tx/0x449d7e1ec6efbfb1910ebe32fe1cd89242720ac0856d1407a1e695e5b347e7fe) | 1,045,798 |
| lock for the creator itself, under a mediator nobody holds the key to | [`0xc022a2d4…`](https://sepolia.etherscan.io/tx/0xc022a2d47e00a42a19b32c2d9b074beafdd452afd335c594c286532e302e4c3d) | 1,674,786 |
| contest, by the creator | [`0xc11de9de…`](https://sepolia.etherscan.io/tx/0xc11de9decaf913ebf6477c9a18869ef6b8f5715af891b1bf164050fe058550c5) | 46,123 |

The lock of the dispute to be decided for the creator was never sent: reading the latest block for its
deadline timed out at the RPC after 5 s, so that dispute and its decision are missing. The creator's
nonces 44 to 46 follow one another without a gap. The script now asks for that block up to three times.

A lock with a mediator costs 110,666 more than one without: the mediator, its period and `decideBy`
fill one more slot of the escrow, which a lock without a mediator leaves empty. The lock for the creator
itself fills that slot too, but its creator and beneficiary are one address, so Zama's ACL records one
permission fewer, and it costs what a lock without a mediator costs. A contest changes only slots that
exist. The decision paid a beneficiary who held 1.0 already; it cost 7,596 more than the refund of
2027-01-01, which also paid into a balance that existed. The 14 transactions cost 0.000000412 ETH in
fees, the contest and the decision included, which the beneficiary and the mediator paid from the ETH
sent to them. The claim can follow from 2027-01-09T08:41:25Z, with
`SMOKE_CLAIM=0xa70ce56253e20eb5015eb96055d624ae3dc9436df3226284eb1f581760381993`.

#### Full run of 2026-09-16

Creator and auditor `0xd81Ad65eF9DdBC6Cf1A81FF2EF21B372EFBf4621`, beneficiary
`0x3e715fAc356AcB5b7A7383e6cbde865bCeF596BB` (made for the run), `SMOKE_AMOUNT` 1, no `SMOKE_REFUND`,
`@zama-fhe/sdk` 3.6.0 on `@fhevm/sdk` 0.13.2. The creator's cUSDTMock balance handle was still zero,
so the script read it as 0.0 (never funded) without a relayer request, and step 1 minted, approved and
wrapped. Times are the script's step times, including the wait for one confirmation, or two before a
decryption; gas is from the receipts.

| Step | Time | Transaction | Gas |
| --- | ---: | --- | ---: |
| mint 1.0 USDTMock | 8.4 s | [`0xe9e177db…`](https://sepolia.etherscan.io/tx/0xe9e177db627ff3d769af661b5724ac2777d57883803e1c7bcd3a1a2af2b1288c) | 51,760 |
| approve | 12.5 s | [`0x41630980…`](https://sepolia.etherscan.io/tx/0x416309800691580524f8d9a2bbe2130c31651e1939a1cb258b0f520c1ac15d79) | 46,600 |
| wrap into 1.0 cUSDTMock | 24.8 s | [`0x567d87cb…`](https://sepolia.etherscan.io/tx/0x567d87cb57e9b868db726e61f1924c8c227fcba10356b3b95150a0428a9186de) | 367,250 |
| `setOperator(escrow, now + 1 h)` | 24.9 s | [`0x79a1a622…`](https://sepolia.etherscan.io/tx/0x79a1a622a864129daa23d887d9c56fee578066222065dab6514c5cbe830c4b51) | 51,129 |
| encrypt 1.0 | 9.6 s | – | – |
| lock, 2 confirmations | 37.0 s | [`0x04259275…`](https://sepolia.etherscan.io/tx/0x04259275f7a6b3a669e196ae6f16bfc9679bee932a3114fdc2507417cc116065), block 11717341 | 682,630 |
| decrypt the amount as creator | 2.8 s | – | – |
| decrypt the amount as beneficiary | 2.3 s | – | – |
| encrypt uint64 max | 4.5 s | – | – |
| lock uint64 max (underfunded) | | [`0xfbe2cd1e…`](https://sepolia.etherscan.io/tx/0xfbe2cd1ed19e4f0c11fd00d5fbcdb80d848b46f700c307656f88879649aeded6), block 11717345 | 657,529 |
| release | | [`0xd9d123e6…`](https://sepolia.etherscan.io/tx/0xd9d123e6f75de8415e88dd0b7343c1b7656c33e797b67ac0fa0f89759d65022c), block 11717348 | 412,902 |

Both decryptions returned 1.0 cUSDTMock, and every relayer step took less than the 10 s a retry waits,
so each succeeded on its first attempt. `escrowOf` showed `Locked` after both locks, with amount handle
`0x506d80703a79c87b91a050038fb7baf8bb1e70c1e4ff0000000000aa36a70500` for the first. The recorded output
ends after `escrowOf` of the underfunded lock; its decryption to 0 and the beneficiary's balance after the
release are not in it. On chain, `escrowOf` shows `Released` for the first `todoRef` and the
beneficiary's balance handle is non-zero. The seven transactions used 2,269,800 gas and cost
0.002420484746174163 ETH at 1.006 to 1.115 gwei: the creator went from 2.247756 to 2.245336 ETH.

#### Cost

- The dry run costs nothing.
- A full run sends 4 transactions when the creator already holds the amount in cUSDTMock
  (`setOperator`, two locks, the release) and 7 when it wraps first; `SMOKE_REFUND` adds a lock and a
  refund. Under Glamsterdam's rules, as mined on 2027-01-01, that is about 4.7 M gas, 5.8 M with
  wrapping and 2.7 M more with the refund. A lock takes 1.67 to 1.78 M, a release 1.15 M, a refund
  1.04 M, a wrap 0.82 M, and mint, approve and `setOperator` 129 to 141 k each. At 1 gwei the whole
  run with wrapping and refund would cost 0.0085 ETH; on 2027-01-01 it cost 0.0000001 ETH. The run
  prints what it paid.
- Before Glamsterdam reached Sepolia, the full run of 2026-09-16 against the earlier source used
  2,269,800 gas and 0.00242 ETH for 7 transactions with wrapping: a lock 682,630 (657,529 for the
  underfunded one), a release 412,902, a wrap 367,250, and mint, approve and `setOperator` 46,600 to
  51,760.
- `SMOKE_DISPUTE` adds 10 transactions: two ETH transfers, three locks, three contests and two
  decisions. As measured on 2027-01-02, an ETH transfer to a new account takes 204,600 gas, a lock
  with a mediator 1.78 M (the third, for the creator itself, 1.67 M), a contest 46,123 and a decision
  1.05 M: about 7.9 M for the whole dispute part. The decision for the creator and the claim are not
  measured yet; the script plans both with the decision's figure. It sends the beneficiary three
  times the gas of two contests and the mediator three times that of two decisions, at the
  `maxFeePerGas` of the moment.
- The `SMOKE_AMOUNT` each run releases stays with a beneficiary whose key is gone, and the
  underfunded lock stays `Locked` over an encrypted 0. With `SMOKE_DISPUTE`, the beneficiary also
  keeps the amount the mediator awarded it.

#### Troubleshooting

- **`Relayer API error [internal_server_error]: Transaction simulation failed: Execution reverted`**
  (HTTP 500 from `/v2/user-decrypt`): in the incident of 2026-08-31 to 2026-09-01, handles created
  after it began would not decrypt, while older ones did. Zama's first analysis pointed to stale RPC
  data in part of the relayer ([community.zama.org/t/4643](https://community.zama.org/t/4643)). The
  script waits two confirmations and retries; when all attempts fail, rerun later before suspecting the
  escrow.
- **`Gao decoding failure: Allowed at most 0 errors ... n=13, deg=4, #shares=9`**: the client got 9
  shares from the 13 KMS nodes, and the reconstruction found one inconsistent share with no room left
  to correct it, as the reporter reads the message
  ([community.zama.org/t/4653](https://community.zama.org/t/4653), also in t/4643).
  fhevm v0.13.4 (2026-09-04) lets the relayer wait for extra shares, which tolerates a bad one;
  whether Sepolia's relayer runs it cannot be seen from outside. It is not the escrow: retry later.
- **`NotEntitledError`, `is not authorized to decrypt handle`**: the SDK reads the ACL through
  `SEPOLIA_RPC_URL` before it asks the relayer. Right after a transaction a lagging RPC can cause it;
  if it persists, the account lacks the grant.
- **`InvalidSigner(address)`** in the simulated lock or a real one: the input proof was made for
  another contract or user, or the SDK's Sepolia addresses no longer match the chain.
- **`ERC7984UnauthorizedSpender(creator, escrow)`** on a lock: the operator approval is missing or
  has lapsed.
- **A lock that decrypts to 0** where `SMOKE_AMOUNT` was expected: the creator's cUSDTMock balance was
  too low, so check step 1.
- **`no result within 240 s`**: an attempt hung, often in the SDK's start-up (the FHE key download
  and WASM). The next attempt starts from a new SDK instance.
- Rerun with `SMOKE_DEBUG=1` to see each relayer request, its job id and retries.

### Redeploy checklist

For another token, fixed at deployment, or when Sepolia moves to FHEVM v0.14
(new ACL, KMS context rotation, unified user decryption; released, not yet on Sepolia), which may
need a newer `@fhevm/solidity` and SDK:

1. For a protocol change, update the library and SDK first; `npm test` and `npm run typecheck` pass.
2. Set `ESCROW_TOKEN` in `.env` if it changes, and check the deployer's ETH.
3. `npm run deploy:sepolia` from a committed tree.
4. Run the two verify commands the deployment printed.
5. [Record the deployment](#record-the-deployment), including `DEFAULT_ESCROW` in
   `scripts/smoke-sepolia.ts`.
6. `npm run smoke:sepolia:dry`, then `npm run smoke:sepolia`.
7. Point the app at the new address. The app is still in `apps/escrow01` of
   [Le-Space/simple-todo](https://github.com/Le-Space/simple-todo), and the paths below are relative
   to that folder. The address is written in four places: `ESCROW_ADDRESS` and
   `ESCROW_DEPLOY_BLOCK` in `src/lib/chain/config.js`, the technical explanations in
   `src/lib/explanations/index.js` (and the address they are tested against in
   `explanations.spec.js`), and the technical consent text in `src/lib/i18n/{en,de}.json`; the docs
   name it as well. Escrows in the old contract stay there: their creators release
   or refund them there, and the old auditor can still decrypt every amount ever locked in it.

### Before relying on a deployment

- cUSDTMock is a UUPS proxy whose owner, a contract, can replace the implementation. The escrow's
  balance depends on that implementation staying the ERC-7984 it is today.
- An auditor named at lock can decrypt that escrow's amount for as long as the ciphertext exists. A
  leaked auditor key cannot be rotated and the permission cannot be taken back, so name nobody when
  nobody needs to read along.
- A mediator decides alone, and its silence pays the beneficiary. A lost mediator key, or a mediator
  that stops answering, ends every contested escrow it holds in the beneficiary's favour. The contract
  cannot replace a mediator.
- A failed decryption on Sepolia is not necessarily this contract; see
  [Troubleshooting](#troubleshooting).

## Deploy with a Ledger

On mainnet no key comes from a file. A Ledger signs the deployment through Foundry's `cast`; Hardhat
only prepares it and checks it afterwards. `hardhat.config.ts` gives the `mainnet` network no accounts,
`DEPLOYER_PRIVATE_KEY` included, so no code from `node_modules` talks to the device. Rehearse on Sepolia
with the same Ledger account first: the steps are the same with `sepolia` in place of `mainnet`.

The escrow has no owner. The account that deploys it has no power over it afterwards and only pays the
gas, but its address stays public as the contract's creator, with everything else it has done.

### What you need

- Foundry's `cast` (this was written against 1.6.0-nightly of 2026-03-13) and a Ledger with the
  Ethereum app, holding the account and its ETH.
- In `.env` or the shell: `MAINNET_RPC_URL` (or `SEPOLIA_RPC_URL`), `DEPLOYER_ADDRESS`, the Ledger
  account's address, and `DEPLOYER_LEDGER_PATH` if it is not Ledger Live's first account (Ledger Live's
  account n is `m/44'/60'/(n-1)'/0/0`). `ETHERSCAN_API_KEY` for the Etherscan verification.
- Gas. eth_estimateGas is the limit the transaction needs, and it uses less: on Sepolia on 2027-01-01
  the deployment used 9,943,746 of an estimated 12,028,598. On mainnet the same day, before
  Glamsterdam, the estimate was 1,763,282, at most 0.00016 ETH at twice that day's base fee of
  0.045 gwei. Once mainnet runs Glamsterdam (planned for 2027-01-26, not confirmed) it will be about
  12 M, as on Sepolia: 0.0011 ETH at twice that base fee, 0.024 ETH at twice 1 gwei.

### Steps

1. From a committed tree, `npm ci`, `npm test` and `npm run typecheck`.
2. `npm run deploy:prepare:mainnet`. [`scripts/prepare-deploy.ts`](scripts/prepare-deploy.ts) signs
   and sends nothing. It refuses a tree that differs from its commit in what goes into the bytecode,
   checks that the token and Zama's three host contracts have code, estimates the deployment (which runs
   the constructor's ERC-165 check), and checks that the account can pay even if the base fee doubles.
   It writes the creation data to `cache/deploy/mainnet.hex`, prints its keccak256, the address the
   escrow will get and the `cast` commands for the next two steps.
3. Turn "Blind signing" on in the Ledger's Ethereum app: the device cannot show what a contract's code
   does. Run `cast wallet address` as printed; it must show `DEPLOYER_ADDRESS`. Then run `cast send
   --create` as printed and confirm on the Ledger only a transaction that sends no ETH, with fees near
   what step 2 printed.
4. Turn blind signing off again.
5. With the `contractAddress` and `transactionHash` that `cast` printed, `npm run check:mainnet`.
   [`scripts/check-deployment.ts`](scripts/check-deployment.ts) reads only. It compares the runtime code
   with the build outside the token's five immutable slots and the transaction's input with the
   creation code and the token's address, and checks the transaction, `token()`,
   `confidentialProtocolId()` (1 on mainnet, 10001 on Sepolia), the Zama config the escrow stored and
   the mediator's 7 to 90 days. It prints the rows for the record.
6. `npm run verify:sourcify:mainnet` and `npm run verify:etherscan:mainnet`, as step 2 printed them.
7. Record the deployment, with the rows from step 5.

Tested on 2027-01-01 without a Ledger: step 2 against Sepolia and mainnet, and step 5 against the
Sepolia deployment of that day (seven checks ok) and the one of 2026-09-16 (runtime code, mediator
period and creation code fail, as they should). Steps 2, 3 and 5 also ran on a local copy of Sepolia
(Foundry's `anvil`), with `cast send --unlocked` from one of its test accounts in place of `--ledger`:
the escrow arrived at the address step 2 named, and step 5 passed. What the Ledger does in step 3 is
untested until the rehearsal on Sepolia.

### What this does not cover

- There is no audit.
- A machine that is not what it seems could hand `cast` other bytes, or replace `cast`. A deployment
  that sends no ETH cannot move what the account holds: the constructor runs as the new contract, not
  as the account. It could deploy other code, which step 5 and Sourcify show before the address is
  used anywhere.
- The deployment's gas changes with Glamsterdam. Prepare again right before sending.
- Everything about the deployment is public: the account, the code and, later, every lock's parties,
  dates and status (see [What stays public](#what-stays-public)).

## Mainnet fork run

`scripts/fork-mainnet.ts` runs the escrow against the cUSDC deployed on Ethereum mainnet, on a local
copy of mainnet. It needs no key, sends nothing to mainnet and costs nothing: Hardhat reads the state it
needs from a mainnet endpoint and runs every transaction in memory.

```bash
MAINNET_RPC_URL=https://ethereum-rpc.publicnode.com npm run fork:mainnet
```

`MAINNET_RPC_URL` must serve state at the fork block for as long as the run takes. Without
`MAINNET_FORK_BLOCK` the run forks a recent block, about 30 behind the latest one; on 2026-12-23
`https://ethereum-rpc.publicnode.com` served that without an account. A pinned older block needs an
endpoint that keeps old state: publicnode wanted a token for it, and 1rpc and Flashbots' endpoint
refused it. `https://cloudflare-eth.com` served old blocks without an account, but answered the same
past block differently on repeated calls (an account's nonce at block 26692269: 858, 858, 838, 858), so
a fork read through it may mix state from different sources. The npm script compiles
first and then runs with `--no-compile`, because the FHEVM plugin's compile hooks expect chain id 31337,
and the fork keeps mainnet's chain id 1 so that `ZamaEthereumConfig` points the escrow at Zama's host
contracts on mainnet.

The run gives a fresh address 210 USDC by writing its balance into USDC's storage on the fork, wraps
it into cUSDC, deploys the escrow and makes it an operator. Then it takes every way out of an escrow,
each time locking the whole cUSDC balance as an existing handle without a proof: a lock with an
auditor, released; a lock without, refunded after the deadline, with a refund before it refused; and
three locks with a mediator, each contested by the beneficiary. The mediator decides the first for the
beneficiary and, after the deadline, when the creator's refund is refused, the second for the creator.
It lets the third lapse, a claim before that and a decision after it are refused, and the beneficiary
claims. After each lock it asks Zama's ACL who may use the locked amount.
Every account in the run is a fresh address that the fork impersonates, so nothing is signed and no
account brings state from mainnet. Hardhat's well-known test accounts have public keys: anyone can send
them tokens on mainnet, and a fork inherits what they hold (on 2026-12-23 the first four held
neither USDC nor cUSDC).

The blocks mined on the fork have no base fee (`initialBaseFeePerGas: 0` in `hardhat.config.ts`).
Without that, the first of them now and then demanded more than Hardhat's own fee estimate offered, and
the run's first transaction was refused, which the FHEVM plugin reports only as "Fhevm assertion failed". Gas used
does not depend on the base fee.

What it shows: the escrow, compiled as it would be deployed, works with the cUSDC implementation and
the ACL and executor as they are deployed on mainnet. The token takes the escrow's empty-proof transfers
for a lock, a release, a refund, a mediator's decision either way and a claim, and the ACL lets the
escrow, the creator and the beneficiary use each locked amount, the auditor only where the lock named
one, and nobody else, the mediator included.

What it cannot show: amounts. Zama's coprocessors compute the ciphertexts and its KMS decrypts them, off
chain, and a fork has neither, so every amount in the run is a handle nobody can read. The Hardhat tests
check the amounts in FHEVM mock mode, and the [Sepolia smoke test](#smoke-test) decrypts them on a real
network. Nor can the run lock a freshly encrypted amount: an input proof comes from Zama's relayer.

### Run of 2026-12-26

Mainnet block 26713870, read through cloudflare-eth.com (publicnode did not resolve that morning),
Hardhat 2.28.6 with its default hardfork, Osaka, the one mainnet runs. Gas includes the token's share; a
hardfork that reprices gas changes these figures. Glamsterdam is one: on Sepolia, which runs it, the
deployment used 9,943,746 gas and a lock 1.67 to 1.78 M (see [Record the deployment](#record-the-deployment)
and the [full run of 2027-01-01](#full-run-of-2027-01-01)). Each `ACL.allow(balance, escrow)` before a lock took
58,400 gas, each `approve` before a wrap 55,558 or 55,570.

| Step | Result | Gas |
| --- | --- | ---: |
| cUSDC and Zama's ACL on the fork | ok | |
| wrap 100 USDC into cUSDC | ok | 392,150 |
| deploy the escrow for cUSDC | ok | 1,456,674 |
| `setOperator(escrow, now + 1 h)` | ok | 51,129 |
| lock the balance without a proof, auditor named | ok | 573,378 |
| release to the beneficiary | ok | 441,364 |
| wrap 50 more USDC | ok | 366,761 |
| lock the balance without a proof, no auditor, deadline in one day | ok | 521,420 |
| refund before the deadline is refused (`DeadlineNotReached`) | ok | |
| wrap 30, 20 and 10 more USDC, before each of the next three locks | ok | 366,749 to 366,761 |
| lock the balance without a proof, mediator named, no auditor, 7-day period (each of three) | ok | 544,054 |
| contest, by the beneficiary (each of three) | ok | 37,723 |
| the mediator decides for the beneficiary | ok | 421,221 |
| refund after the deadline | ok | 413,621 |
| refund of a contested escrow is refused (`EscrowContested`) | ok | |
| the mediator decides for the creator | ok | 418,585 |
| claim before the mediator's period is over is refused (`MediatorPeriodNotOver`) | ok | |
| a decision after the mediator's period is refused (`MediatorPeriodOver`) | ok | |
| claim by the beneficiary after the mediator's silence | ok | 418,687 |
| lock a freshly encrypted amount | skipped | |

Against the run of 2026-12-23 before the mediator (block 26693414), a lock without a mediator costs
about 1,000 gas more, for the longer argument list and its checks; a lock that names a mediator about
22,600 more again, for one more storage slot; the deployment 478,000 more, for the larger contract. A
payment costs 413,000 to 421,000 gas whichever function makes it. The release cost 20,000 more because
it was the first payment to the beneficiary, whose balance slot was still empty. A contest moves no
money and computes nothing encrypted: 37,723 gas.

The token read on that block: "Confidential USDC" (cUSDC), 6 decimals, rate 1, wrapping USDC
`0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`; proxy `0xe978F22157048E5DB8E5d07971376e86671672B2`,
implementation `0x2ABad2203Eba104b52cf040cCcFA100Df15687F8`; ACL
`0xcA2E8f1F656CD25C01F05d0b243Ab1ecd4a8ffb6`.
