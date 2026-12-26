import { FhevmType } from "@fhevm/hardhat-plugin";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import type { ContractTransactionReceipt, ContractTransactionResponse } from "ethers";
import { ethers, fhevm } from "hardhat";

import type { ConfidentialTodoEscrow, ConfidentialTokenNextMock, ConfidentialUSDTMock, USDTMock } from "../types";

// ConfidentialTodoEscrow.Status
const Status = { None: 0n, Locked: 1n, Released: 2n, Refunded: 3n, Contested: 4n };

const DAY = 24 * 60 * 60;

// Token units: cUSDTMock has 6 decimals, like USDT.
const usdt = (whole: number) => BigInt(Math.round(whole * 1_000_000));

/** A todo reference as a client computes it: keccak256(abi.encode(todoId, salt)), salt random. */
function todoRef(todoId: string): string {
  const salt = ethers.hexlify(ethers.randomBytes(32));
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string", "bytes32"], [todoId, salt]));
}

async function mined(tx: Promise<ContractTransactionResponse>): Promise<ContractTransactionReceipt> {
  const receipt = await (await tx).wait();
  if (!receipt) throw new Error("transaction was not mined");
  return receipt;
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  expect.fail("expected the promise to reject");
}

describe("ConfidentialTodoEscrow", function () {
  let deployer: HardhatEthersSigner; // deploys the escrow and is nobody's auditor
  let alice: HardhatEthersSigner; // creates the todo and locks its budget
  let bob: HardhatEthersSigner; // the todo is delegated to him
  let auditor: HardhatEthersSigner; // named as auditor at lock, unless a test names someone else or nobody
  let mallory: HardhatEthersSigner; // everyone else
  let mediator: HardhatEthersSigner; // named as mediator at lock where a test says so

  let usdtMock: USDTMock;
  let cusdt: ConfidentialUSDTMock;
  let cusdtAddress: string;
  let escrow: ConfidentialTodoEscrow;
  let escrowAddress: string;

  // What each step cost, printed once at the end of the run.
  const costs = new Map<string, { gas: bigint; hcu: number; depth: number }>();

  function record(step: string, receipt: ContractTransactionReceipt) {
    const { globalHCU, maxHCUDepth } = fhevm.computeTransactionHCU(receipt);
    costs.set(step, { gas: receipt.gasUsed, hcu: globalHCU, depth: maxHCUDepth });
  }

  before(async function () {
    [deployer, alice, bob, auditor, mallory, mediator] = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      // Time travel and the mock coprocessor's instant decryption do not exist on Sepolia.
      this.skip();
    }

    usdtMock = await (await ethers.getContractFactory("USDTMock")).deploy();
    cusdt = await (await ethers.getContractFactory("ConfidentialUSDTMock")).deploy(await usdtMock.getAddress());
    cusdtAddress = await cusdt.getAddress();
    escrow = await (await ethers.getContractFactory("ConfidentialTodoEscrow")).deploy(cusdtAddress);
    escrowAddress = await escrow.getAddress();
    await fhevm.assertCoprocessorInitialized(escrow, "ConfidentialTodoEscrow");
  });

  after(function () {
    if (costs.size === 0) return;
    console.log("\n    Cost per step (mock coprocessor; HCU uses the same per-operation prices as Sepolia):");
    for (const [step, { gas, hcu, depth }] of costs) {
      console.log(
        `      ${step.padEnd(22)} gas ${gas.toString().padStart(7)}   HCU ${String(hcu).padStart(7)}   depth ${depth}`,
      );
    }
  });

  /** Mints USDT to `holder` and wraps it into the confidential token, as a user does before locking. */
  async function wrap(holder: HardhatEthersSigner, amount: bigint) {
    await mined(usdtMock.mint(holder.address, amount));
    await mined(usdtMock.connect(holder).approve(cusdtAddress, amount));
    await mined(cusdt.connect(holder).wrap(holder.address, amount));
  }

  /** Makes the escrow an operator of `holder`'s balance, lapsing ten minutes later, as a client should. */
  async function approveEscrow(holder: HardhatEthersSigner) {
    await mined(cusdt.connect(holder).setOperator(escrowAddress, (await time.latest()) + 10 * 60));
  }

  async function lock(
    creator: HardhatEthersSigner,
    ref: string,
    beneficiary: string,
    amount: bigint,
    deadline: number,
    named: string = auditor.address,
    mediatorAddress: string = ethers.ZeroAddress,
    mediatorPeriod: number = 0,
  ): Promise<ContractTransactionReceipt> {
    const input = await fhevm.createEncryptedInput(escrowAddress, creator.address).add64(amount).encrypt();
    return mined(
      escrow
        .connect(creator)
        .lock(ref, beneficiary, input.handles[0], input.inputProof, deadline, named, mediatorAddress, mediatorPeriod),
    );
  }

  /** Alice locks `amount` for Bob with `mediator` named, as the dispute tests do. */
  async function lockMediated(
    ref: string,
    amount: bigint,
    deadline: number,
    period: number = 30 * DAY,
  ): Promise<ContractTransactionReceipt> {
    return lock(alice, ref, bob.address, amount, deadline, auditor.address, mediator.address, period);
  }

  async function deadlineIn(seconds: number): Promise<number> {
    return (await time.latest()) + seconds;
  }

  /** `holder`'s balance, decrypted by `holder`. A balance never touched has no ciphertext yet: 0. */
  async function balanceOf(holder: HardhatEthersSigner): Promise<bigint> {
    const handle = await cusdt.confidentialBalanceOf(holder.address);
    if (handle === ethers.ZeroHash) return 0n;
    return fhevm.userDecryptEuint(FhevmType.euint64, handle, cusdtAddress, holder);
  }

  /** A contract cannot sign a decryption request, so the escrow's own balance is read via the mock's debugger. */
  async function escrowBalance(): Promise<bigint> {
    const handle = await cusdt.confidentialBalanceOf(escrowAddress);
    if (handle === ethers.ZeroHash) return 0n;
    return fhevm.debugger.decryptEuint(FhevmType.euint64, handle);
  }

  /** The amount locked under (`creator`, `ref`), decrypted by `reader`. */
  async function lockedAmount(creator: HardhatEthersSigner, ref: string, reader: HardhatEthersSigner): Promise<bigint> {
    const { amount } = await escrow.escrowOf(creator.address, ref);
    return fhevm.userDecryptEuint(FhevmType.euint64, amount, escrowAddress, reader);
  }

  it("locks a budget and releases it to the beneficiary", async function () {
    await wrap(alice, usdt(1000));
    const ref = todoRef("todo-1");
    const deadline = await deadlineIn(7 * DAY);

    expect(await balanceOf(alice)).to.equal(usdt(1000));
    expect(await balanceOf(bob)).to.equal(0n);
    expect(await escrowBalance()).to.equal(0n);

    await approveEscrow(alice);
    const lockReceipt = await lock(alice, ref, bob.address, usdt(250), deadline);
    record("lock", lockReceipt);
    await expect(lockReceipt)
      .to.emit(escrow, "Locked")
      .withArgs(alice.address, ref, bob.address, deadline, auditor.address, ethers.ZeroAddress, 0);

    const locked = await escrow.escrowOf(alice.address, ref);
    expect(locked.beneficiary).to.equal(bob.address);
    expect(locked.auditor).to.equal(auditor.address);
    expect(locked.mediator).to.equal(ethers.ZeroAddress);
    expect(locked.mediatorPeriod).to.equal(0n);
    expect(locked.decideBy).to.equal(0n);
    expect(locked.deadline).to.equal(BigInt(deadline));
    expect(locked.status).to.equal(Status.Locked);
    expect(await lockedAmount(alice, ref, alice)).to.equal(usdt(250));
    expect(await balanceOf(alice)).to.equal(usdt(750));
    expect(await balanceOf(bob)).to.equal(0n);
    expect(await escrowBalance()).to.equal(usdt(250));

    const releaseReceipt = await mined(escrow.connect(alice).release(ref));
    record("release", releaseReceipt);
    await expect(releaseReceipt).to.emit(escrow, "Released").withArgs(alice.address, ref, bob.address);

    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Released);
    expect(await balanceOf(alice)).to.equal(usdt(750));
    expect(await balanceOf(bob)).to.equal(usdt(250));
    expect(await escrowBalance()).to.equal(0n);
  });

  it("stores an encrypted 0 for an underfunded lock, and a release moves 0", async function () {
    await wrap(alice, usdt(100));
    await approveEscrow(alice);
    const ref = todoRef("todo-underfunded");

    const receipt = await lock(alice, ref, bob.address, usdt(250), await deadlineIn(7 * DAY));
    record("lock (underfunded)", receipt);

    // The lock did not revert, and nothing public says it came up short.
    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Locked);
    expect(await lockedAmount(alice, ref, alice)).to.equal(0n);
    expect(await balanceOf(alice)).to.equal(usdt(100));
    expect(await escrowBalance()).to.equal(0n);

    await mined(escrow.connect(alice).release(ref));

    expect(await balanceOf(bob)).to.equal(0n);
    expect(await balanceOf(alice)).to.equal(usdt(100));
  });

  it("lets the auditor named at lock decrypt the locked amount, and not a stranger", async function () {
    await wrap(alice, usdt(500));
    await approveEscrow(alice);
    const ref = todoRef("todo-audited");
    await lock(alice, ref, bob.address, usdt(123.456789), await deadlineIn(7 * DAY));

    expect(await lockedAmount(alice, ref, auditor)).to.equal(usdt(123.456789));
    expect(await lockedAmount(alice, ref, bob)).to.equal(usdt(123.456789));
    expect(await lockedAmount(alice, ref, alice)).to.equal(usdt(123.456789));

    const refused = await rejection(lockedAmount(alice, ref, mallory));
    expect(refused.message).to.match(/is not authorized to user decrypt handle/);

    // The refusal is the ACL's answer, not the client's.
    const { amount } = await escrow.escrowOf(alice.address, ref);
    const { ACLAddress } = await fhevm.getCoprocessorConfig(escrowAddress);
    const acl = new ethers.Contract(
      ACLAddress,
      ["function persistAllowed(bytes32 handle, address account) view returns (bool)"],
      ethers.provider,
    );
    for (const account of [escrowAddress, alice.address, bob.address, auditor.address]) {
      expect(await acl.persistAllowed(amount, account), account).to.equal(true);
    }
    expect(await acl.persistAllowed(amount, mallory.address)).to.equal(false);
  });

  it("lets nobody but the two parties decrypt an escrow locked without an auditor", async function () {
    await wrap(alice, usdt(500));
    await approveEscrow(alice);
    const ref = todoRef("todo-unaudited");
    const deadline = await deadlineIn(7 * DAY);

    const receipt = await lock(alice, ref, bob.address, usdt(42), deadline, ethers.ZeroAddress);
    record("lock (no auditor)", receipt);
    await expect(receipt)
      .to.emit(escrow, "Locked")
      .withArgs(alice.address, ref, bob.address, deadline, ethers.ZeroAddress, ethers.ZeroAddress, 0);
    expect((await escrow.escrowOf(alice.address, ref)).auditor).to.equal(ethers.ZeroAddress);

    expect(await lockedAmount(alice, ref, alice)).to.equal(usdt(42));
    expect(await lockedAmount(alice, ref, bob)).to.equal(usdt(42));
    for (const reader of [auditor, mallory, deployer]) {
      const refused = await rejection(lockedAmount(alice, ref, reader));
      expect(refused.message, reader.address).to.match(/is not authorized to user decrypt handle/);
    }

    const { amount } = await escrow.escrowOf(alice.address, ref);
    const { ACLAddress } = await fhevm.getCoprocessorConfig(escrowAddress);
    const acl = new ethers.Contract(
      ACLAddress,
      ["function persistAllowed(bytes32 handle, address account) view returns (bool)"],
      ethers.provider,
    );
    for (const account of [escrowAddress, alice.address, bob.address]) {
      expect(await acl.persistAllowed(amount, account), account).to.equal(true);
    }
    for (const account of [auditor.address, mallory.address, deployer.address, ethers.ZeroAddress]) {
      expect(await acl.persistAllowed(amount, account), account).to.equal(false);
    }

    // A release still pays the full amount.
    await mined(escrow.connect(alice).release(ref));
    expect(await balanceOf(bob)).to.equal(usdt(42));
  });

  it("keeps the auditor of one escrow out of another", async function () {
    await wrap(alice, usdt(500));
    await approveEscrow(alice);
    const audited = todoRef("todo-audited-by-auditor");
    const other = todoRef("todo-audited-by-mallory");
    await lock(alice, audited, bob.address, usdt(10), await deadlineIn(7 * DAY), auditor.address);
    await lock(alice, other, bob.address, usdt(20), await deadlineIn(7 * DAY), mallory.address);

    expect(await lockedAmount(alice, audited, auditor)).to.equal(usdt(10));
    expect(await lockedAmount(alice, other, mallory)).to.equal(usdt(20));
    expect((await rejection(lockedAmount(alice, other, auditor))).message).to.match(
      /is not authorized to user decrypt handle/,
    );
    expect((await rejection(lockedAmount(alice, audited, mallory))).message).to.match(
      /is not authorized to user decrypt handle/,
    );
  });

  it("reverts a release by anyone but the creator", async function () {
    await wrap(alice, usdt(300));
    await approveEscrow(alice);
    const ref = todoRef("todo-not-yours");
    await lock(alice, ref, bob.address, usdt(300), await deadlineIn(7 * DAY));

    for (const caller of [mallory, bob, auditor]) {
      await expect(escrow.connect(caller).release(ref))
        .to.be.revertedWithCustomError(escrow, "EscrowNotFound")
        .withArgs(caller.address, ref);
    }

    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Locked);
    expect(await balanceOf(bob)).to.equal(0n);
    expect(await escrowBalance()).to.equal(usdt(300));
  });

  it("refunds only after the deadline", async function () {
    await wrap(alice, usdt(400));
    await approveEscrow(alice);
    const ref = todoRef("todo-refund");
    const deadline = await deadlineIn(2 * DAY);
    await lock(alice, ref, bob.address, usdt(400), deadline);
    expect(await balanceOf(alice)).to.equal(0n);

    await expect(escrow.connect(alice).refund(ref))
      .to.be.revertedWithCustomError(escrow, "DeadlineNotReached")
      .withArgs(deadline);

    // A block stamped exactly at the deadline is not after it.
    await time.setNextBlockTimestamp(deadline);
    await expect(escrow.connect(alice).refund(ref))
      .to.be.revertedWithCustomError(escrow, "DeadlineNotReached")
      .withArgs(deadline);

    // Nobody else can take the refund once it is due.
    await time.setNextBlockTimestamp(deadline + 1);
    await expect(escrow.connect(mallory).refund(ref))
      .to.be.revertedWithCustomError(escrow, "EscrowNotFound")
      .withArgs(mallory.address, ref);

    const receipt = await mined(escrow.connect(alice).refund(ref));
    record("refund", receipt);
    await expect(receipt).to.emit(escrow, "Refunded").withArgs(alice.address, ref);

    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Refunded);
    expect(await balanceOf(alice)).to.equal(usdt(400));
    expect(await balanceOf(bob)).to.equal(0n);
    expect(await escrowBalance()).to.equal(0n);
  });

  it("reverts a second release", async function () {
    await wrap(alice, usdt(200));
    await approveEscrow(alice);
    const ref = todoRef("todo-twice");
    await lock(alice, ref, bob.address, usdt(200), await deadlineIn(7 * DAY));

    await mined(escrow.connect(alice).release(ref));
    await expect(escrow.connect(alice).release(ref))
      .to.be.revertedWithCustomError(escrow, "EscrowClosed")
      .withArgs(alice.address, ref, Status.Released);

    expect(await balanceOf(bob)).to.equal(usdt(200));
  });

  it("reverts a release after a refund, and a refund after a release", async function () {
    await wrap(alice, usdt(600));
    await approveEscrow(alice);
    const refunded = todoRef("todo-refunded");
    const released = todoRef("todo-released");
    const deadline = await deadlineIn(DAY);
    await lock(alice, refunded, bob.address, usdt(100), deadline);
    await lock(alice, released, bob.address, usdt(200), deadline);

    await mined(escrow.connect(alice).release(released));
    await time.increaseTo(deadline + 1);
    await mined(escrow.connect(alice).refund(refunded));

    await expect(escrow.connect(alice).release(refunded))
      .to.be.revertedWithCustomError(escrow, "EscrowClosed")
      .withArgs(alice.address, refunded, Status.Refunded);
    await expect(escrow.connect(alice).refund(released))
      .to.be.revertedWithCustomError(escrow, "EscrowClosed")
      .withArgs(alice.address, released, Status.Released);

    expect(await balanceOf(alice)).to.equal(usdt(400));
    expect(await balanceOf(bob)).to.equal(usdt(200));
    expect(await escrowBalance()).to.equal(0n);
  });

  it("reverts a second lock under the same todoRef, also after a release", async function () {
    await wrap(alice, usdt(300));
    await approveEscrow(alice);
    const ref = todoRef("todo-relock");
    await lock(alice, ref, bob.address, usdt(100), await deadlineIn(7 * DAY));

    const input = await fhevm.createEncryptedInput(escrowAddress, alice.address).add64(usdt(100)).encrypt();
    const relock = async () =>
      escrow
        .connect(alice)
        .lock(
          ref,
          bob.address,
          input.handles[0],
          input.inputProof,
          await deadlineIn(7 * DAY),
          auditor.address,
          ethers.ZeroAddress,
          0,
        );

    await expect(relock()).to.be.revertedWithCustomError(escrow, "EscrowExists").withArgs(alice.address, ref);
    await mined(escrow.connect(alice).release(ref));
    await expect(relock()).to.be.revertedWithCustomError(escrow, "EscrowExists").withArgs(alice.address, ref);

    expect(await balanceOf(alice)).to.equal(usdt(200));
    expect(await balanceOf(bob)).to.equal(usdt(100));
  });

  it("keeps a creator's todoRef out of reach of someone who locks under it first", async function () {
    await wrap(alice, usdt(500));
    const ref = todoRef("todo-front-run");
    const deadline = await deadlineIn(7 * DAY);

    // Mallory copies the reference from Alice's pending transaction and locks under it first.
    await approveEscrow(mallory);
    await lock(mallory, ref, mallory.address, usdt(1), deadline);

    await approveEscrow(alice);
    await lock(alice, ref, bob.address, usdt(500), deadline);
    await mined(escrow.connect(alice).release(ref));

    expect(await balanceOf(bob)).to.equal(usdt(500));
    expect((await escrow.escrowOf(mallory.address, ref)).status).to.equal(Status.Locked);
    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Released);
  });

  it("needs the escrow to be an operator of the creator's balance", async function () {
    await wrap(alice, usdt(50));
    const ref = todoRef("todo-no-operator");

    const input = await fhevm.createEncryptedInput(escrowAddress, alice.address).add64(usdt(50)).encrypt();
    await expect(
      escrow
        .connect(alice)
        .lock(
          ref,
          bob.address,
          input.handles[0],
          input.inputProof,
          await deadlineIn(DAY),
          auditor.address,
          ethers.ZeroAddress,
          0,
        ),
    )
      .to.be.revertedWithCustomError(cusdt, "ERC7984UnauthorizedSpender")
      .withArgs(alice.address, escrowAddress);

    // An approval that has lapsed is no approval.
    await approveEscrow(alice);
    await time.increase(11 * 60);
    await expect(
      escrow
        .connect(alice)
        .lock(
          ref,
          bob.address,
          input.handles[0],
          input.inputProof,
          await deadlineIn(DAY),
          auditor.address,
          ethers.ZeroAddress,
          0,
        ),
    )
      .to.be.revertedWithCustomError(cusdt, "ERC7984UnauthorizedSpender")
      .withArgs(alice.address, escrowAddress);

    expect(await balanceOf(alice)).to.equal(usdt(50));
  });

  it("rejects an encrypted amount made for someone else", async function () {
    await wrap(alice, usdt(50));
    await approveEscrow(mallory);
    const ref = todoRef("todo-replayed-input");

    // Alice's encrypted amount and proof, as they appear in her pending transaction.
    const input = await fhevm.createEncryptedInput(escrowAddress, alice.address).add64(usdt(50)).encrypt();
    const replay = escrow
      .connect(mallory)
      .lock(
        ref,
        mallory.address,
        input.handles[0],
        input.inputProof,
        await deadlineIn(DAY),
        auditor.address,
        ethers.ZeroAddress,
        0,
      );
    await expect(replay).to.be.revertedWithCustomError(
      ...fhevm.revertedWithCustomErrorArgs("InputVerifier", "InvalidSigner"),
    );
    expect((await escrow.escrowOf(mallory.address, ref)).status).to.equal(Status.None);
  });

  it("verifies the encrypted amount itself instead of forwarding it to the token", async function () {
    await wrap(alice, usdt(70));
    await approveEscrow(alice);
    const ref = todoRef("todo-bound-input");
    const deadline = await deadlineIn(DAY);

    // lock() takes an amount encrypted for the escrow and the creator, as in every test above.
    // One encrypted for the token instead fails the escrow's own verification.
    const forToken = await fhevm.createEncryptedInput(cusdtAddress, alice.address).add64(usdt(70)).encrypt();
    await expect(
      escrow.connect(alice).lock(
        ref,
        bob.address,
        forToken.handles[0],
        forToken.inputProof,
        deadline,
        auditor.address,
        ethers.ZeroAddress,
        0,
      ),
    ).to.be.revertedWithCustomError(...fhevm.revertedWithCustomErrorArgs("InputVerifier", "InvalidSigner"));

    // A contract that forwards handle and proof to the token's confidentialTransferFrom(from, to,
    // externalEuint64, bytes) fails with an amount encrypted for it and the creator: the token verifies
    // the proof for (token, forwarding contract), not for (forwarding contract, creator).
    const forwarder = await (await ethers.getContractFactory("ForwardingEscrowMock")).deploy(cusdtAddress);
    const forwarderAddress = await forwarder.getAddress();
    await mined(cusdt.connect(alice).setOperator(forwarderAddress, (await time.latest()) + 10 * 60));
    const forForwarder = await fhevm.createEncryptedInput(forwarderAddress, alice.address).add64(usdt(70)).encrypt();
    await expect(
      forwarder.connect(alice).lock(forForwarder.handles[0], forForwarder.inputProof),
    ).to.be.revertedWithCustomError(...fhevm.revertedWithCustomErrorArgs("InputVerifier", "InvalidSigner"));

    // Encrypting for what the token checks makes forwarding work, but then the proof names no creator:
    // Mallory replays Alice's input against her own balance and decrypts Alice's amount.
    const replayable = await fhevm.createEncryptedInput(cusdtAddress, forwarderAddress).add64(usdt(70)).encrypt();
    await wrap(mallory, usdt(1000));
    await mined(cusdt.connect(mallory).setOperator(forwarderAddress, (await time.latest()) + 10 * 60));
    const receipt = await mined(forwarder.connect(mallory).lock(replayable.handles[0], replayable.inputProof));
    const transfer = receipt.logs
      .filter((log) => log.address.toLowerCase() === cusdtAddress.toLowerCase())
      .map((log) => cusdt.interface.parseLog(log))
      .find((event) => event?.name === "ConfidentialTransfer");
    expect(transfer, "ConfidentialTransfer event").to.not.equal(undefined);
    expect(await fhevm.userDecryptEuint(FhevmType.euint64, transfer!.args.amount, cusdtAddress, mallory)).to.equal(
      usdt(70),
    );

    expect(await balanceOf(alice)).to.equal(usdt(70));
  });

  it("takes an existing handle without a proof only from someone who may use it", async function () {
    await wrap(alice, usdt(300));
    await approveEscrow(alice);
    const first = todoRef("todo-first");
    await lock(alice, first, bob.address, usdt(120), await deadlineIn(7 * DAY));
    const { amount } = await escrow.escrowOf(alice.address, first);

    // With an empty proof, FHE.fromExternal takes the handle as it is, if the caller may use it.
    // Mallory may not use the amount Alice locked.
    await wrap(mallory, usdt(300));
    await approveEscrow(mallory);
    await expect(
      escrow
        .connect(mallory)
        .lock(
          todoRef("todo-copy"),
          mallory.address,
          amount,
          "0x",
          await deadlineIn(DAY),
          auditor.address,
          ethers.ZeroAddress,
          0,
        ),
    )
      .to.be.revertedWithCustomError(escrow, "SenderNotAllowedToUseHandle")
      .withArgs(amount, mallory.address);

    // Alice may: the same amount again for another todo, without encrypting it again.
    const second = todoRef("todo-second");
    await mined(
      escrow.connect(alice).lock(
        second,
        bob.address,
        amount,
        "0x",
        await deadlineIn(7 * DAY),
        auditor.address,
        ethers.ZeroAddress,
        0,
      ),
    );
    expect(await lockedAmount(alice, second, alice)).to.equal(usdt(120));
    expect(await balanceOf(alice)).to.equal(usdt(60));
    expect(await balanceOf(mallory)).to.equal(usdt(300));
  });

  it("needs the escrow to be allowed on a handle given without a proof", async function () {
    await wrap(alice, usdt(80));
    await approveEscrow(alice);
    const ref = todoRef("todo-own-balance");

    // Alice may use the handle of her own balance; the escrow may not, so it cannot hand it on.
    const balance = await cusdt.confidentialBalanceOf(alice.address);
    await expect(escrow.connect(alice).lock(
      ref,
      bob.address,
      balance,
      "0x",
      await deadlineIn(DAY),
      auditor.address,
      ethers.ZeroAddress,
      0,
    ))
      .to.be.revertedWithCustomError(...fhevm.revertedWithCustomErrorArgs("ACL", "SenderNotAllowed"))
      .withArgs(escrowAddress);

    // Once she allows the escrow on it, her whole balance is locked, still without a proof.
    const { ACLAddress } = await fhevm.getCoprocessorConfig(escrowAddress);
    const acl = new ethers.Contract(ACLAddress, ["function allow(bytes32 handle, address account)"], alice);
    await mined(acl.allow(balance, escrowAddress));
    await mined(escrow.connect(alice).lock(
      ref,
      bob.address,
      balance,
      "0x",
      await deadlineIn(DAY),
      auditor.address,
      ethers.ZeroAddress,
      0,
    ));
    expect(await lockedAmount(alice, ref, alice)).to.equal(usdt(80));
    expect(await balanceOf(alice)).to.equal(0n);
  });

  it("locks an encrypted 0 for a zero handle without a proof", async function () {
    await wrap(alice, usdt(10));
    await approveEscrow(alice);
    const ref = todoRef("todo-zero-handle");

    await mined(
      escrow.connect(alice).lock(
        ref,
        bob.address,
        ethers.ZeroHash,
        "0x",
        await deadlineIn(DAY),
        auditor.address,
        ethers.ZeroAddress,
        0,
      ),
    );

    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Locked);
    expect(await lockedAmount(alice, ref, alice)).to.equal(0n);
    expect(await balanceOf(alice)).to.equal(usdt(10));
  });

  it("validates a lock's arguments before touching the token", async function () {
    const ref = todoRef("todo-arguments");
    const input = await fhevm.createEncryptedInput(escrowAddress, alice.address).add64(usdt(1)).encrypt();
    const attempt = (todo: string, beneficiary: string, deadline: number | bigint) =>
      escrow.connect(alice).lock(
        todo,
        beneficiary,
        input.handles[0],
        input.inputProof,
        deadline,
        auditor.address,
        ethers.ZeroAddress,
        0,
      );

    const now = await time.latest();
    await expect(attempt(ethers.ZeroHash, bob.address, now + DAY)).to.be.revertedWithCustomError(escrow, "ZeroTodoRef");
    await expect(attempt(ref, ethers.ZeroAddress, now + DAY))
      .to.be.revertedWithCustomError(escrow, "InvalidBeneficiary")
      .withArgs(ethers.ZeroAddress);
    await expect(attempt(ref, escrowAddress, now + DAY))
      .to.be.revertedWithCustomError(escrow, "InvalidBeneficiary")
      .withArgs(escrowAddress);
    await expect(attempt(ref, bob.address, now))
      .to.be.revertedWithCustomError(escrow, "InvalidDeadline")
      .withArgs(now);
    const tooFar = now + 400 * DAY;
    await expect(attempt(ref, bob.address, tooFar))
      .to.be.revertedWithCustomError(escrow, "InvalidDeadline")
      .withArgs(tooFar);
    // A deadline in milliseconds, the classic JavaScript slip.
    const inMilliseconds = BigInt(now + DAY) * 1000n;
    await expect(attempt(ref, bob.address, inMilliseconds))
      .to.be.revertedWithCustomError(escrow, "InvalidDeadline")
      .withArgs(inMilliseconds);
  });

  it("accepts only an ERC-7984 token, and has no auditor of its own", async function () {
    const factory = await ethers.getContractFactory("ConfidentialTodoEscrow");
    const plainErc20 = await usdtMock.getAddress();

    await expect(factory.deploy(plainErc20))
      .to.be.revertedWithCustomError(factory, "TokenNotERC7984")
      .withArgs(plainErc20);
    await expect(factory.deploy(mallory.address))
      .to.be.revertedWithCustomError(factory, "TokenNotERC7984")
      .withArgs(mallory.address);

    expect(await escrow.token()).to.equal(cusdtAddress);
    // The auditor is named per lock; the contract keeps none for every escrow.
    const functions = escrow.interface.fragments.flatMap((fragment) =>
      fragment.type === "function" ? [(fragment as unknown as { name: string }).name] : [],
    );
    expect(functions).to.include("lock").and.to.not.include("auditor");
  });

  it("locks with a mediator and its period, in public, and keeps the mediator out of the amount", async function () {
    await wrap(alice, usdt(500));
    await approveEscrow(alice);
    const ref = todoRef("todo-mediated");
    const deadline = await deadlineIn(7 * DAY);

    const receipt = await lockMediated(ref, usdt(200), deadline);
    record("lock (mediator)", receipt);
    await expect(receipt)
      .to.emit(escrow, "Locked")
      .withArgs(alice.address, ref, bob.address, deadline, auditor.address, mediator.address, 30 * DAY);

    const locked = await escrow.escrowOf(alice.address, ref);
    expect(locked.status).to.equal(Status.Locked);
    expect(locked.mediator).to.equal(mediator.address);
    expect(locked.mediatorPeriod).to.equal(BigInt(30 * DAY));
    expect(locked.decideBy).to.equal(0n);

    // Naming a mediator grants it nothing on the amount.
    const refused = await rejection(lockedAmount(alice, ref, mediator));
    expect(refused.message).to.match(/is not authorized to user decrypt handle/);
    const { ACLAddress } = await fhevm.getCoprocessorConfig(escrowAddress);
    const acl = new ethers.Contract(
      ACLAddress,
      ["function persistAllowed(bytes32 handle, address account) view returns (bool)"],
      ethers.provider,
    );
    expect(await acl.persistAllowed(locked.amount, mediator.address)).to.equal(false);

    // Named as auditor as well, it can read.
    const read = todoRef("todo-mediated-and-audited");
    await lock(alice, read, bob.address, usdt(50), deadline, mediator.address, mediator.address, 30 * DAY);
    expect(await lockedAmount(alice, read, mediator)).to.equal(usdt(50));
  });

  it("validates the mediator and its period before touching the token", async function () {
    await wrap(alice, usdt(10));
    await approveEscrow(alice);
    const deadline = await deadlineIn(7 * DAY);
    const ref = todoRef("todo-mediator-arguments");
    const attempt = (mediatorAddress: string, period: number) =>
      escrow
        .connect(alice)
        .lock(ref, bob.address, ethers.ZeroHash, "0x", deadline, ethers.ZeroAddress, mediatorAddress, period);

    // No mediator, no period.
    await expect(attempt(ethers.ZeroAddress, 7 * DAY))
      .to.be.revertedWithCustomError(escrow, "InvalidMediatorPeriod")
      .withArgs(7 * DAY);
    // Neither party, nor the escrow itself, can be the mediator.
    for (const party of [alice.address, bob.address, escrowAddress]) {
      await expect(attempt(party, 30 * DAY)).to.be.revertedWithCustomError(escrow, "InvalidMediator").withArgs(party);
    }
    // A period from 7 to 90 days.
    for (const period of [0, 7 * DAY - 1, 90 * DAY + 1]) {
      await expect(attempt(mediator.address, period))
        .to.be.revertedWithCustomError(escrow, "InvalidMediatorPeriod")
        .withArgs(period);
    }
    for (const period of [7 * DAY, 90 * DAY]) {
      const ref = todoRef(`todo-period-${period}`);
      await mined(
        escrow
          .connect(alice)
          .lock(ref, bob.address, ethers.ZeroHash, "0x", deadline, ethers.ZeroAddress, mediator.address, period),
      );
      expect((await escrow.escrowOf(alice.address, ref)).mediatorPeriod).to.equal(BigInt(period));
    }
  });

  it("lets only the beneficiary contest, once, and only an escrow with a mediator", async function () {
    await wrap(alice, usdt(300));
    await approveEscrow(alice);
    const ref = todoRef("todo-contested");
    const unmediated = todoRef("todo-without-mediator");
    const deadline = await deadlineIn(7 * DAY);
    await lockMediated(ref, usdt(200), deadline);
    await lock(alice, unmediated, bob.address, usdt(100), deadline);

    for (const caller of [alice, mediator, mallory]) {
      await expect(escrow.connect(caller).contest(alice.address, ref))
        .to.be.revertedWithCustomError(escrow, "NotBeneficiary")
        .withArgs(caller.address);
    }
    await expect(escrow.connect(bob).contest(alice.address, unmediated))
      .to.be.revertedWithCustomError(escrow, "NoMediator")
      .withArgs(alice.address, unmediated);
    await expect(escrow.connect(bob).contest(mallory.address, ref))
      .to.be.revertedWithCustomError(escrow, "EscrowNotFound")
      .withArgs(mallory.address, ref);
    // Nothing to resolve or claim before a contest.
    await expect(escrow.connect(mediator).resolve(alice.address, ref, true))
      .to.be.revertedWithCustomError(escrow, "NotContested")
      .withArgs(alice.address, ref, Status.Locked);
    await expect(escrow.connect(bob).claim(alice.address, ref))
      .to.be.revertedWithCustomError(escrow, "NotContested")
      .withArgs(alice.address, ref, Status.Locked);

    const receipt = await mined(escrow.connect(bob).contest(alice.address, ref));
    record("contest", receipt);
    const contestedAt = (await ethers.provider.getBlock(receipt.blockNumber))!.timestamp;
    const decideBy = BigInt(contestedAt + 30 * DAY);
    await expect(receipt).to.emit(escrow, "Contested").withArgs(alice.address, ref, decideBy);

    const contested = await escrow.escrowOf(alice.address, ref);
    expect(contested.status).to.equal(Status.Contested);
    expect(contested.decideBy).to.equal(decideBy);
    await expect(escrow.connect(bob).contest(alice.address, ref))
      .to.be.revertedWithCustomError(escrow, "EscrowContested")
      .withArgs(alice.address, ref);
    expect(await escrowBalance()).to.equal(usdt(300));
  });

  it("takes a contest until the deadline and not after, and a contest stops the refund", async function () {
    await wrap(alice, usdt(300));
    await approveEscrow(alice);
    const inTime = todoRef("todo-contest-in-time");
    const late = todoRef("todo-contest-late");
    const deadline = await deadlineIn(2 * DAY);
    await lockMediated(inTime, usdt(100), deadline);
    await lockMediated(late, usdt(200), deadline);

    // A block stamped exactly at the deadline is not after it.
    await time.setNextBlockTimestamp(deadline);
    await mined(escrow.connect(bob).contest(alice.address, inTime));
    await time.setNextBlockTimestamp(deadline + 1);
    await expect(escrow.connect(bob).contest(alice.address, late))
      .to.be.revertedWithCustomError(escrow, "DeadlinePassed")
      .withArgs(deadline);

    // The uncontested escrow is refunded as usual; the contested one only by the mediator.
    await mined(escrow.connect(alice).refund(late));
    await expect(escrow.connect(alice).refund(inTime))
      .to.be.revertedWithCustomError(escrow, "EscrowContested")
      .withArgs(alice.address, inTime);
    expect((await escrow.escrowOf(alice.address, inTime)).status).to.equal(Status.Contested);
    expect(await balanceOf(alice)).to.equal(usdt(200));
    expect(await escrowBalance()).to.equal(usdt(100));
  });

  it("lets the creator end a dispute by releasing", async function () {
    await wrap(alice, usdt(150));
    await approveEscrow(alice);
    const ref = todoRef("todo-conceded");
    await lockMediated(ref, usdt(150), await deadlineIn(7 * DAY));
    await mined(escrow.connect(bob).contest(alice.address, ref));

    await expect(escrow.connect(alice).release(ref))
      .to.emit(escrow, "Released")
      .withArgs(alice.address, ref, bob.address);
    expect(await balanceOf(bob)).to.equal(usdt(150));
    await expect(escrow.connect(mediator).resolve(alice.address, ref, false))
      .to.be.revertedWithCustomError(escrow, "NotContested")
      .withArgs(alice.address, ref, Status.Released);
  });

  it("pays the beneficiary when the mediator decides for him", async function () {
    await wrap(alice, usdt(300));
    await approveEscrow(alice);
    const ref = todoRef("todo-resolved-for-bob");
    await lockMediated(ref, usdt(300), await deadlineIn(7 * DAY));
    await mined(escrow.connect(bob).contest(alice.address, ref));

    for (const caller of [mallory, alice, bob, auditor]) {
      await expect(escrow.connect(caller).resolve(alice.address, ref, true))
        .to.be.revertedWithCustomError(escrow, "NotMediator")
        .withArgs(caller.address);
    }

    const receipt = await mined(escrow.connect(mediator).resolve(alice.address, ref, true));
    record("resolve (beneficiary)", receipt);
    await expect(receipt).to.emit(escrow, "Resolved").withArgs(alice.address, ref, mediator.address, true);
    await expect(receipt).to.emit(escrow, "Released").withArgs(alice.address, ref, bob.address);
    await expect(receipt).to.not.emit(escrow, "Refunded");

    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Released);
    expect(await balanceOf(bob)).to.equal(usdt(300));
    expect(await balanceOf(alice)).to.equal(0n);
    expect(await escrowBalance()).to.equal(0n);
    await expect(escrow.connect(bob).claim(alice.address, ref))
      .to.be.revertedWithCustomError(escrow, "NotContested")
      .withArgs(alice.address, ref, Status.Released);
  });

  it("returns the amount to the creator when the mediator decides for her, before the deadline too", async function () {
    await wrap(alice, usdt(250));
    await approveEscrow(alice);
    const ref = todoRef("todo-resolved-for-alice");
    const deadline = await deadlineIn(7 * DAY);
    await lockMediated(ref, usdt(250), deadline);
    await mined(escrow.connect(bob).contest(alice.address, ref));

    const receipt = await mined(escrow.connect(mediator).resolve(alice.address, ref, false));
    record("resolve (creator)", receipt);
    expect((await ethers.provider.getBlock(receipt.blockNumber))!.timestamp).to.be.below(deadline);
    await expect(receipt).to.emit(escrow, "Resolved").withArgs(alice.address, ref, mediator.address, false);
    await expect(receipt).to.emit(escrow, "Refunded").withArgs(alice.address, ref);
    await expect(receipt).to.not.emit(escrow, "Released");

    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Refunded);
    expect(await balanceOf(alice)).to.equal(usdt(250));
    expect(await balanceOf(bob)).to.equal(0n);
    expect(await escrowBalance()).to.equal(0n);
  });

  it("lets the mediator decide until decideBy, and the beneficiary claim after it", async function () {
    await wrap(alice, usdt(400));
    await approveEscrow(alice);
    const decided = todoRef("todo-decided-at-the-last-second");
    const silent = todoRef("todo-mediator-silent");
    const deadline = await deadlineIn(7 * DAY);
    await lockMediated(decided, usdt(100), deadline, 7 * DAY);
    await lockMediated(silent, usdt(300), deadline, 7 * DAY);
    await mined(escrow.connect(bob).contest(alice.address, decided));
    await mined(escrow.connect(bob).contest(alice.address, silent));
    const decidedBy = Number((await escrow.escrowOf(alice.address, decided)).decideBy);
    const silentBy = Number((await escrow.escrowOf(alice.address, silent)).decideBy);
    expect(silentBy).to.be.above(decidedBy);

    // A block stamped exactly at decideBy is not after it: the mediator may still decide.
    await time.setNextBlockTimestamp(decidedBy);
    await mined(escrow.connect(mediator).resolve(alice.address, decided, false));

    await time.setNextBlockTimestamp(silentBy);
    await expect(escrow.connect(bob).claim(alice.address, silent))
      .to.be.revertedWithCustomError(escrow, "MediatorPeriodNotOver")
      .withArgs(silentBy);
    await time.setNextBlockTimestamp(silentBy + 1);
    await expect(escrow.connect(mediator).resolve(alice.address, silent, false))
      .to.be.revertedWithCustomError(escrow, "MediatorPeriodOver")
      .withArgs(silentBy);
    for (const caller of [alice, mediator, mallory]) {
      await expect(escrow.connect(caller).claim(alice.address, silent))
        .to.be.revertedWithCustomError(escrow, "NotBeneficiary")
        .withArgs(caller.address);
    }

    const receipt = await mined(escrow.connect(bob).claim(alice.address, silent));
    record("claim", receipt);
    await expect(receipt).to.emit(escrow, "Released").withArgs(alice.address, silent, bob.address);
    await expect(receipt).to.not.emit(escrow, "Resolved");

    expect((await escrow.escrowOf(alice.address, silent)).status).to.equal(Status.Released);
    expect(await balanceOf(bob)).to.equal(usdt(300));
    expect(await balanceOf(alice)).to.equal(usdt(100));
    expect(await escrowBalance()).to.equal(0n);
  });

  it("emits no amounts and no amount handles", async function () {
    await wrap(alice, usdt(150));
    await approveEscrow(alice);
    const released = todoRef("todo-events-released");
    const refunded = todoRef("todo-events-refunded");
    const resolved = todoRef("todo-events-resolved");
    const claimed = todoRef("todo-events-claimed");
    const deadline = await deadlineIn(DAY);

    const receipts = [
      await lock(alice, released, bob.address, usdt(40), deadline),
      await lock(alice, refunded, bob.address, usdt(50), deadline),
      await lockMediated(resolved, usdt(30), deadline, 7 * DAY),
      await lockMediated(claimed, usdt(30), deadline, 7 * DAY),
      await mined(escrow.connect(alice).release(released)),
      await mined(escrow.connect(bob).contest(alice.address, resolved)),
      await mined(escrow.connect(bob).contest(alice.address, claimed)),
      await mined(escrow.connect(mediator).resolve(alice.address, resolved, false)),
    ];
    await time.increaseTo(deadline + 1);
    receipts.push(await mined(escrow.connect(alice).refund(refunded)));
    await time.increaseTo((await escrow.escrowOf(alice.address, claimed)).decideBy + 1n);
    receipts.push(await mined(escrow.connect(bob).claim(alice.address, claimed)));

    const handles: string[] = [];
    for (const ref of [released, refunded, resolved, claimed]) {
      handles.push((await escrow.escrowOf(alice.address, ref)).amount.slice(2).toLowerCase());
    }

    const escrowLogs = receipts.flatMap((receipt) =>
      receipt.logs.filter((log) => log.address.toLowerCase() === escrowAddress.toLowerCase()),
    );
    expect(escrowLogs.map((log) => escrow.interface.parseLog(log)?.name)).to.deep.equal([
      "Locked",
      "Locked",
      "Locked",
      "Locked",
      "Released",
      "Contested",
      "Contested",
      "Resolved",
      "Refunded",
      "Refunded",
      "Released",
    ]);
    for (const log of escrowLogs) {
      const payload = [...log.topics, log.data].join("").toLowerCase();
      for (const handle of handles) expect(payload).to.not.contain(handle);
    }

    // The only bytes32 an event carries is the todo reference; the rest are addresses, times and an outcome.
    const plain = ["uint64 deadline", "uint32 mediatorPeriod", "uint64 decideBy", "bool toBeneficiary"];
    for (const name of ["Locked", "Released", "Refunded", "Contested", "Resolved"] as const) {
      const inputs = escrow.interface.getEvent(name).inputs.map((input) => `${input.type} ${input.name}`);
      expect(inputs.filter((input) => !input.startsWith("address ") && !plain.includes(input))).to.deep.equal([
        "bytes32 todoRef",
      ]);
    }
  });
});

// The interface a token like cUSDC may be upgraded to, while an escrow already deployed cannot change:
// OpenZeppelin's ERC-7984 as of 0.6.0-rc.0, with no transfers that take a bare handle and with an
// encrypted spending limit per operator.
describe("ConfidentialTodoEscrow against OpenZeppelin's ERC-7984 0.6.0-rc.0", function () {
  let alice: HardhatEthersSigner;
  let bob: HardhatEthersSigner;
  let auditor: HardhatEthersSigner;

  let usdc: USDTMock;
  let token: ConfidentialTokenNextMock;
  let tokenAddress: string;
  let escrow: ConfidentialTodoEscrow;
  let escrowAddress: string;

  // The limit handle that makes an operator unlimited, ~bytes32(0).
  const UNLIMITED = ethers.toBeHex(ethers.MaxUint256, 32);

  before(async function () {
    [, alice, bob, auditor] = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();

    usdc = await (await ethers.getContractFactory("USDTMock")).deploy();
    token = await (await ethers.getContractFactory("ConfidentialTokenNextMock")).deploy(await usdc.getAddress());
    tokenAddress = await token.getAddress();
    escrow = await (await ethers.getContractFactory("ConfidentialTodoEscrow")).deploy(tokenAddress);
    escrowAddress = await escrow.getAddress();
  });

  async function wrap(holder: HardhatEthersSigner, amount: bigint) {
    await mined(usdc.mint(holder.address, amount));
    await mined(usdc.connect(holder).approve(tokenAddress, amount));
    await mined(token.connect(holder).wrap(holder.address, amount));
  }

  async function lock(creator: HardhatEthersSigner, ref: string, amount: bigint, deadline: number) {
    const input = await fhevm.createEncryptedInput(escrowAddress, creator.address).add64(amount).encrypt();
    return mined(
      escrow.connect(creator).lock(
        ref,
        bob.address,
        input.handles[0],
        input.inputProof,
        deadline,
        auditor.address,
        ethers.ZeroAddress,
        0,
      ),
    );
  }

  async function balanceOf(holder: HardhatEthersSigner): Promise<bigint> {
    const handle = await token.confidentialBalanceOf(holder.address);
    if (handle === ethers.ZeroHash) return 0n;
    return fhevm.userDecryptEuint(FhevmType.euint64, handle, tokenAddress, holder);
  }

  async function lockedAmount(ref: string): Promise<bigint> {
    const { amount } = await escrow.escrowOf(alice.address, ref);
    return fhevm.userDecryptEuint(FhevmType.euint64, amount, escrowAddress, alice);
  }

  it("is a token without the bare-handle transfers, which the escrow accepts by its new id", async function () {
    // It reports the ERC-165 id of the 0.6 interface and not the 0.5 one; the escrow was deployed against it anyway.
    expect(await token.supportsInterface("0x2f40018a")).to.equal(true);
    expect(await token.supportsInterface("0x4958f2a4")).to.equal(false);
    expect(await escrow.token()).to.equal(tokenAddress);

    const bare = new ethers.Interface([
      "function confidentialTransfer(address to, bytes32 amount)",
      "function confidentialTransferFrom(address from, address to, bytes32 amount)",
    ]);
    const handle = ethers.hexlify(ethers.randomBytes(32));
    for (const data of [
      bare.encodeFunctionData("confidentialTransfer", [bob.address, handle]),
      bare.encodeFunctionData("confidentialTransferFrom", [alice.address, bob.address, handle]),
    ]) {
      await expect(alice.sendTransaction({ to: tokenAddress, data })).to.be.reverted;
    }
  });

  it("locks and releases with an unlimited operator", async function () {
    await wrap(alice, usdt(500));
    await mined(token.connect(alice).setOperator(escrowAddress, (await time.latest()) + 10 * 60, UNLIMITED, "0x"));
    const ref = todoRef("todo-next-release");

    await lock(alice, ref, usdt(200), (await time.latest()) + 7 * DAY);
    expect(await lockedAmount(ref)).to.equal(usdt(200));
    expect(await balanceOf(alice)).to.equal(usdt(300));

    await mined(escrow.connect(alice).release(ref));
    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Released);
    expect(await balanceOf(bob)).to.equal(usdt(200));
  });

  it("refunds after the deadline", async function () {
    await wrap(alice, usdt(100));
    await mined(token.connect(alice).setOperator(escrowAddress, (await time.latest()) + 10 * 60, UNLIMITED, "0x"));
    const ref = todoRef("todo-next-refund");
    const deadline = (await time.latest()) + DAY;

    await lock(alice, ref, usdt(100), deadline);
    expect(await balanceOf(alice)).to.equal(0n);

    await time.increaseTo(deadline + 1);
    await mined(escrow.connect(alice).refund(ref));
    expect((await escrow.escrowOf(alice.address, ref)).status).to.equal(Status.Refunded);
    expect(await balanceOf(alice)).to.equal(usdt(100));
  });

  it("moves nothing for a lock above the operator's limit, and the limit's worth below it", async function () {
    await wrap(alice, usdt(1000));
    const limit = await fhevm.createEncryptedInput(tokenAddress, alice.address).add64(usdt(100)).encrypt();
    await mined(
      token
        .connect(alice)
        .setOperator(escrowAddress, (await time.latest()) + 10 * 60, limit.handles[0], limit.inputProof),
    );
    const deadline = (await time.latest()) + 7 * DAY;

    // Above the limit: the lock goes through over an encrypted 0, as an underfunded one does.
    const above = todoRef("todo-next-above-limit");
    await lock(alice, above, usdt(250), deadline);
    expect((await escrow.escrowOf(alice.address, above)).status).to.equal(Status.Locked);
    expect(await lockedAmount(above)).to.equal(0n);

    const within = todoRef("todo-next-within-limit");
    await lock(alice, within, usdt(80), deadline);
    expect(await lockedAmount(within)).to.equal(usdt(80));
    expect(await balanceOf(alice)).to.equal(usdt(920));
  });
});
