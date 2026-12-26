// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ERC165Checker} from "@openzeppelin/contracts/utils/introspection/ERC165Checker.sol";

/**
 * @title ConfidentialTodoEscrow
 * @notice Holds the budget of a delegated todo in an ERC-7984 confidential token until the todo's
 * creator releases it to the beneficiary, or takes it back after a deadline. The amount is an
 * encrypted `euint64` from the creator's input to the beneficiary's balance: the creator, the
 * beneficiary and the auditor the creator names for that escrow, if any, can decrypt it, and nobody
 * else.
 *
 * A creator may also name a mediator at lock. Then the beneficiary can contest the escrow until its
 * deadline, which stops the refund, and the mediator decides within its period: everything to the
 * beneficiary or everything back to the creator. If the mediator does not decide in time, the
 * beneficiary can claim the amount: the creator chose the mediator and bears its silence. There is no
 * split. Without a mediator, an escrow cannot be contested.
 *
 * What stays public: who locks, for whom, with which auditor and mediator, when, the deadline, the
 * mediator's period, whether the escrow was contested and how it ended, which function was called and
 * the todo reference. So `todoRef` must not be a todo's plain id. Compute it off-chain as a salted hash,
 * for example `keccak256(abi.encode(todoId, salt))` with 32 random bytes of `salt` kept with the todo
 * and shared with the beneficiary. Without the salt, anyone who knows a todo's id can find its escrow.
 *
 * Escrows are keyed by creator and `todoRef` together. {release} and {refund} look the escrow up
 * under `msg.sender`, which is what makes them creator-only, and nobody can block a creator's
 * `todoRef` by locking under it first. A `todoRef` is used once per creator: after a release or a
 * refund, locking again needs a new reference (a new salt).
 *
 * The token is fixed at deployment and must declare ERC-7984 through ERC-165, in the interface of
 * OpenZeppelin's confidential contracts 0.5 or 0.6. The escrow calls only its transfers that take an
 * input proof, with an empty proof (see {_asInput}). There is no owner, no fee and no way to move a
 * locked amount other than {release}, {refund}, {resolve} and {claim}.
 */
contract ConfidentialTodoEscrow is ZamaEthereumConfig {
    /// @dev Contested comes last so that the values of the others stay what they were before it existed.
    /// Released and Refunded say where the money went, whoever sent it there.
    enum Status {
        None,
        Locked,
        Released,
        Refunded,
        Contested
    }

    struct Escrow {
        address beneficiary;
        address auditor;
        uint64 deadline;
        Status status;
        euint64 amount;
        // One more storage slot, left empty by a lock without a mediator.
        address mediator;
        uint32 mediatorPeriod;
        uint64 decideBy;
    }

    /// @notice The furthest a deadline may lie in the future. Mostly catches a deadline given in
    /// milliseconds, which would otherwise keep the creator from a refund for millennia.
    uint64 public constant MAX_LOCK_DURATION = 365 days;

    /// @notice The shortest and the longest time a mediator may be given to decide, counted from the
    /// contest. Too short leaves no time to hear both sides; too long keeps the beneficiary waiting.
    uint32 public constant MIN_MEDIATOR_PERIOD = 7 days;
    uint32 public constant MAX_MEDIATOR_PERIOD = 90 days;

    /// @notice The only token this escrow accepts.
    IERC7984 public immutable token;

    mapping(address creator => mapping(bytes32 todoRef => Escrow)) private _escrows;

    /// @dev Events carry no amounts and no amount handles. `auditor` and `mediator` are the zero address
    /// when the creator named none, and `mediatorPeriod` is then 0; they are not indexed, because an event
    /// takes three indexed fields at most.
    event Locked(
        address indexed creator,
        bytes32 indexed todoRef,
        address indexed beneficiary,
        uint64 deadline,
        address auditor,
        address mediator,
        uint32 mediatorPeriod
    );
    /// @dev Emitted for every payment to the beneficiary: a release, a mediator's decision for the
    /// beneficiary and a claim after the mediator's silence.
    event Released(address indexed creator, bytes32 indexed todoRef, address indexed beneficiary);
    /// @dev Emitted for every payment back to the creator: a refund and a mediator's decision for the creator.
    event Refunded(address indexed creator, bytes32 indexed todoRef);
    event Contested(address indexed creator, bytes32 indexed todoRef, uint64 decideBy);
    /// @dev Followed by Released or Refunded in the same transaction.
    event Resolved(address indexed creator, bytes32 indexed todoRef, address indexed mediator, bool toBeneficiary);

    error TokenNotERC7984(address token);
    error ZeroTodoRef();
    error InvalidBeneficiary(address beneficiary);
    error InvalidDeadline(uint64 deadline);
    error EscrowExists(address creator, bytes32 todoRef);
    error EscrowNotFound(address creator, bytes32 todoRef);
    error EscrowClosed(address creator, bytes32 todoRef, Status status);
    error DeadlineNotReached(uint64 deadline);
    error InvalidMediator(address mediator);
    error InvalidMediatorPeriod(uint32 mediatorPeriod);
    error NoMediator(address creator, bytes32 todoRef);
    error NotBeneficiary(address caller);
    error NotMediator(address caller);
    error DeadlinePassed(uint64 deadline);
    error EscrowContested(address creator, bytes32 todoRef);
    error NotContested(address creator, bytes32 todoRef, Status status);
    error MediatorPeriodOver(uint64 decideBy);
    error MediatorPeriodNotOver(uint64 decideBy);

    /// @dev ERC-165 id of `IERC7984` as of OpenZeppelin's confidential contracts 0.6.0-rc.0, which drops the
    /// transfers that take a bare handle and gives operators a limit. A token upgraded to it reports this id
    /// and no longer the 0.5 one, `type(IERC7984).interfaceId` here (0x4958f2a4). The tests deploy the escrow
    /// against a token of each version.
    bytes4 private constant IERC7984_0_6_INTERFACE_ID = 0x2f40018a;

    constructor(IERC7984 token_) {
        if (
            !ERC165Checker.supportsInterface(address(token_), type(IERC7984).interfaceId) &&
            !ERC165Checker.supportsInterface(address(token_), IERC7984_0_6_INTERFACE_ID)
        ) {
            revert TokenNotERC7984(address(token_));
        }
        token = token_;
    }

    /**
     * @notice Locks a budget for `todoRef`, pulled from the caller, for `beneficiary`, refundable to the
     * caller after `deadline`, readable by `auditor` too unless that is the zero address.
     * @dev Two things must be in place before the call:
     * - the caller made this contract an operator on the token (`token.setOperator(escrow, until)`),
     *   best with an `until` only minutes away. The escrow only ever pulls from `msg.sender`, so nobody
     *   else can spend that approval through it;
     * - `encAmount` and `inputProof` were encrypted for this contract and the caller, i.e.
     *   `createEncryptedInput(escrowAddress, callerAddress)`. The proof is bound to both, so a copy
     *   taken from the mempool is useless to anyone else.
     *
     * With an empty `inputProof`, `FHE.fromExternal` takes `encAmount` as an existing handle, provided
     * the caller may use it, and this contract must be allowed on it as well: in practice, the amount
     * of an earlier escrow locked again without encrypting it again.
     *
     * An ERC-7984 transfer does not revert when the balance is too low; it moves an encrypted 0. The
     * escrow stores the handle the token returns, the amount actually transferred, so it never promises
     * more than it holds. The lock succeeds either way and nobody on-chain can tell which happened: the
     * creator should decrypt the stored amount (see {escrowOf}) before handing the todo over.
     *
     * `auditor` may decrypt this escrow's amount and no other's; the zero address names nobody, and then
     * only the creator and the beneficiary can. The ACL keeps that permission for as long as the
     * ciphertext exists: an auditor cannot be changed or removed after the lock. Like the beneficiary,
     * the auditor's address is public.
     *
     * `mediator` decides if the beneficiary contests, within `mediatorPeriod` seconds of the contest,
     * between {MIN_MEDIATOR_PERIOD} and {MAX_MEDIATOR_PERIOD}. The zero address names nobody, with a
     * period of 0, and then the escrow cannot be contested. Neither the creator nor the beneficiary can
     * be the mediator; who else is behind the address, a person, a Safe or another contract, the escrow
     * does not check. The mediator does not get to decrypt the amount: name it as auditor too for that.
     * Both are fixed at the lock and public.
     */
    function lock(
        bytes32 todoRef,
        address beneficiary,
        externalEuint64 encAmount,
        bytes calldata inputProof,
        uint64 deadline,
        address auditor,
        address mediator,
        uint32 mediatorPeriod
    ) external {
        if (todoRef == bytes32(0)) revert ZeroTodoRef();
        if (beneficiary == address(0) || beneficiary == address(this)) revert InvalidBeneficiary(beneficiary);
        if (deadline <= block.timestamp || deadline > block.timestamp + MAX_LOCK_DURATION) {
            revert InvalidDeadline(deadline);
        }
        if (mediator == address(0)) {
            if (mediatorPeriod != 0) revert InvalidMediatorPeriod(mediatorPeriod);
        } else {
            if (mediator == msg.sender || mediator == beneficiary || mediator == address(this)) {
                revert InvalidMediator(mediator);
            }
            if (mediatorPeriod < MIN_MEDIATOR_PERIOD || mediatorPeriod > MAX_MEDIATOR_PERIOD) {
                revert InvalidMediatorPeriod(mediatorPeriod);
            }
        }

        Escrow storage escrow = _escrows[msg.sender][todoRef];
        if (escrow.status != Status.None) revert EscrowExists(msg.sender, todoRef);

        // Recorded before the token is called, so the escrow already exists if anything re-enters.
        escrow.beneficiary = beneficiary;
        escrow.auditor = auditor;
        escrow.deadline = deadline;
        escrow.status = Status.Locked;
        if (mediator != address(0)) {
            escrow.mediator = mediator;
            escrow.mediatorPeriod = mediatorPeriod;
        }

        // Verified here rather than in the token, so the proof is bound to this contract and the
        // creator. The token needs its own (transient) permission to compute with the amount.
        euint64 requested = FHE.fromExternal(encAmount, inputProof);
        FHE.allowTransient(requested, address(token));
        euint64 transferred = token.confidentialTransferFrom(msg.sender, address(this), _asInput(requested), "");

        // The token already grants itself, the sender and the recipient access to what it returns,
        // but IERC7984 does not promise that; the escrow grants what it relies on itself.
        FHE.allowThis(transferred);
        FHE.allow(transferred, msg.sender);
        FHE.allow(transferred, beneficiary);
        if (auditor != address(0)) FHE.allow(transferred, auditor);
        escrow.amount = transferred;

        emit Locked(msg.sender, todoRef, beneficiary, deadline, auditor, mediator, mediatorPeriod);
    }

    /**
     * @notice Sends the amount locked under the caller's `todoRef` to its beneficiary.
     * @dev Only the creator can release, at any time while the escrow is open, including after the
     * deadline and while it is contested, which ends the dispute. Without a mediator the beneficiary has
     * no on-chain claim: releasing stays the creator's decision.
     */
    function release(bytes32 todoRef) external {
        Escrow storage escrow = _openEscrow(msg.sender, todoRef);
        escrow.status = Status.Released;
        _send(escrow.amount, escrow.beneficiary);
        emit Released(msg.sender, todoRef, escrow.beneficiary);
    }

    /// @notice Returns the amount locked under the caller's `todoRef` to the caller once the deadline
    /// has passed, that is from the first block whose timestamp is later than the deadline. Not while
    /// the escrow is contested: then only the mediator can send the amount back.
    function refund(bytes32 todoRef) external {
        Escrow storage escrow = _openEscrow(msg.sender, todoRef);
        if (escrow.status == Status.Contested) revert EscrowContested(msg.sender, todoRef);
        if (block.timestamp <= escrow.deadline) revert DeadlineNotReached(escrow.deadline);
        escrow.status = Status.Refunded;
        _send(escrow.amount, msg.sender);
        emit Refunded(msg.sender, todoRef);
    }

    /**
     * @notice Contests `creator`'s escrow under `todoRef`: the refund stops, and its mediator must decide
     * within its period, counted from this block.
     * @dev Only the beneficiary, only if the creator named a mediator, only once, and only until the
     * deadline, that is in a block whose timestamp is not later than it. The beneficiary contests when
     * the creator does not release; the escrow does not ask why.
     */
    function contest(address creator, bytes32 todoRef) external {
        Escrow storage escrow = _openEscrow(creator, todoRef);
        if (msg.sender != escrow.beneficiary) revert NotBeneficiary(msg.sender);
        if (escrow.mediator == address(0)) revert NoMediator(creator, todoRef);
        if (escrow.status == Status.Contested) revert EscrowContested(creator, todoRef);
        if (block.timestamp > escrow.deadline) revert DeadlinePassed(escrow.deadline);
        uint64 decideBy = uint64(block.timestamp) + escrow.mediatorPeriod;
        escrow.status = Status.Contested;
        escrow.decideBy = decideBy;
        emit Contested(creator, todoRef, decideBy);
    }

    /**
     * @notice The mediator's decision on a contested escrow: everything to the beneficiary, or everything
     * back to the creator.
     * @dev Only the mediator named at the lock, only while the escrow is contested and until `decideBy`,
     * that is in a block whose timestamp is not later than it. After that, the beneficiary can {claim}.
     */
    function resolve(address creator, bytes32 todoRef, bool toBeneficiary) external {
        Escrow storage escrow = _contestedEscrow(creator, todoRef);
        if (msg.sender != escrow.mediator) revert NotMediator(msg.sender);
        if (block.timestamp > escrow.decideBy) revert MediatorPeriodOver(escrow.decideBy);
        emit Resolved(creator, todoRef, msg.sender, toBeneficiary);
        if (toBeneficiary) {
            escrow.status = Status.Released;
            _send(escrow.amount, escrow.beneficiary);
            emit Released(creator, todoRef, escrow.beneficiary);
        } else {
            escrow.status = Status.Refunded;
            _send(escrow.amount, creator);
            emit Refunded(creator, todoRef);
        }
    }

    /**
     * @notice Pays a contested escrow to its beneficiary once its mediator has let `decideBy` pass
     * without a decision.
     * @dev Only the beneficiary, from the first block whose timestamp is later than `decideBy`.
     */
    function claim(address creator, bytes32 todoRef) external {
        Escrow storage escrow = _contestedEscrow(creator, todoRef);
        if (msg.sender != escrow.beneficiary) revert NotBeneficiary(msg.sender);
        if (block.timestamp <= escrow.decideBy) revert MediatorPeriodNotOver(escrow.decideBy);
        escrow.status = Status.Released;
        _send(escrow.amount, escrow.beneficiary);
        emit Released(creator, todoRef, escrow.beneficiary);
    }

    /**
     * @notice The escrow `creator` holds under `todoRef`.
     * @return beneficiary Who a release pays.
     * @return deadline Once a block is later than this, the creator may take the amount back, unless the
     * escrow is contested; until then, the beneficiary may contest it if it has a mediator.
     * @return status None, Locked, Contested, Released or Refunded.
     * @return amount Handle of the locked amount. Stays decryptable by the creator, the beneficiary
     * and the auditor, if any, after a release or refund, as a record of what was locked.
     * @return auditor Who else may decrypt the amount; the zero address when the creator named nobody.
     * @return mediator Who decides a contest; the zero address when the creator named nobody.
     * @return mediatorPeriod Seconds the mediator has to decide, counted from the contest; 0 without one.
     * @return decideBy Set by the contest: once a block is later than this, the beneficiary may claim.
     */
    function escrowOf(address creator, bytes32 todoRef)
        external
        view
        returns (
            address beneficiary,
            uint64 deadline,
            Status status,
            euint64 amount,
            address auditor,
            address mediator,
            uint32 mediatorPeriod,
            uint64 decideBy
        )
    {
        Escrow storage escrow = _escrows[creator][todoRef];
        return (
            escrow.beneficiary,
            escrow.deadline,
            escrow.status,
            escrow.amount,
            escrow.auditor,
            escrow.mediator,
            escrow.mediatorPeriod,
            escrow.decideBy
        );
    }

    /// @dev An escrow that still holds its amount: locked or contested.
    function _openEscrow(address creator, bytes32 todoRef) private view returns (Escrow storage escrow) {
        escrow = _escrows[creator][todoRef];
        if (escrow.status == Status.None) revert EscrowNotFound(creator, todoRef);
        if (escrow.status != Status.Locked && escrow.status != Status.Contested) {
            revert EscrowClosed(creator, todoRef, escrow.status);
        }
    }

    function _contestedEscrow(address creator, bytes32 todoRef) private view returns (Escrow storage escrow) {
        escrow = _escrows[creator][todoRef];
        if (escrow.status == Status.None) revert EscrowNotFound(creator, todoRef);
        if (escrow.status != Status.Contested) revert NotContested(creator, todoRef, escrow.status);
    }

    function _send(euint64 amount, address to) private {
        // The token computes with the amount, so it needs permission to use it. OpenZeppelin's ERC7984
        // kept a persistent one when it returned this handle from the lock, but IERC7984 does not
        // promise that, so the escrow grants one for this transaction. The escrow holds at least what
        // was locked, so the transfer moves all of it.
        FHE.allowTransient(amount, address(token));
        token.confidentialTransfer(to, _asInput(amount), "");
    }

    /**
     * @dev The escrow calls only the token's transfers that take an input proof, and passes an empty
     * proof: the token then takes the handle as it is, provided the escrow may use it
     * (`FHE.fromExternal`). The transfers that take a bare handle are gone from OpenZeppelin's
     * ERC-7984 after 0.5.3 (OpenZeppelin/openzeppelin-confidential-contracts#367, in 0.6.0-rc.0),
     * and the token behind this escrow can be upgraded by its owner, while the escrow cannot. The
     * proof-taking transfers are in both the old and the new interface, and the new one documents
     * this use: an existing handle with an empty proof.
     */
    function _asInput(euint64 amount) private pure returns (externalEuint64) {
        return externalEuint64.wrap(euint64.unwrap(amount));
    }
}
