// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title CipherVault — a confidential guessing game on the Zama Protocol
/// @notice A vault hides one of 16 doors. The winning door is chosen on-chain by the
///         FHEVM encrypted CSPRNG and stays encrypted for the whole round: nobody —
///         not even the contract owner — can see it. Players submit *encrypted*
///         guesses, so rivals and mempool watchers cannot copy a good guess.
///         After each guess the contract computes an encrypted distance hint
///         (0 = open, 1 = hot, 2 = warm, 3 = cold) that only the guessing player
///         can decrypt. Progress is private: you know how close you are, nobody
///         else does. The first exact guess wins. Winning is proven publicly:
///         every guess carries an encrypted exact-flag that is publicly
///         decryptable, and `finalizeWin` requires a KMS-signed decryption proof
///         showing all earlier flags are false and the winning flag is true.
///         Anyone can verify the outcome; nobody can forge it.
/// @dev Confidentiality design:
///      - target door: `FHE.randEuint8(16)`, ACL = this contract only, until the
///        round closes (then publicly decryptable for the reveal).
///      - guesses: client-side encrypted inputs with ZKPoK (`FHE.fromExternal`).
///      - hints: ACL = this contract + the guessing player only.
///      - exact flags: publicly decryptable by design (verifiable fairness).
///      If any of these values were public, the game would break: a public
///      target ends the hunt instantly, public guesses let rivals copy the
///      leader, and public hints leak everyone's progress.
contract CipherVault is ZamaEthereumConfig {
    uint8 public constant DOORS = 16;
    uint8 public constant MAX_GUESSES_PER_PLAYER = 4;
    uint16 public constant MAX_GUESSES_PER_ROUND = 64;
    uint256 public constant ROUND_BLOCKS = 7200; // ~24h on Sepolia

    struct Guess {
        address player;
        euint8 hint; // 0 open, 1 hot (dist 1-2), 2 warm (3-5), 3 cold (6+)
        ebool exact;
    }

    struct Round {
        euint8 target;
        uint256 startBlock;
        uint16 guessCount;
        bool closed;
        address winner;
        bool targetRevealed;
        uint8 revealedTarget;
    }

    uint256 public currentRoundId;
    mapping(uint256 => Round) private _rounds;
    mapping(uint256 => Guess[]) private _guesses;
    mapping(uint256 => mapping(address => uint8)) public guessesUsed;
    mapping(address => uint256) public points;
    address[] public players;
    mapping(address => bool) private _seenPlayer;

    event RoundStarted(uint256 indexed roundId, uint256 startBlock);
    event GuessMade(uint256 indexed roundId, uint16 indexed guessIndex, address indexed player, euint8 hint, ebool exact);
    event RoundWon(uint256 indexed roundId, address indexed winner, uint16 winningGuessIndex, uint256 pointsAwarded);
    event RoundExpired(uint256 indexed roundId);
    event TargetRevealed(uint256 indexed roundId, uint8 target);

    error RoundAlreadyActive();
    error NoActiveRound();
    error RoundClosed();
    error RoundExpiredError();
    error GuessLimitReached();
    error RoundGuessCapReached();
    error InvalidGuessIndex();
    error NotWinningProof();
    error TargetNotRevealable();
    error TargetAlreadyRevealed();

    /// @notice Start a new round. The target door is generated on-chain by the
    ///         encrypted CSPRNG and is never visible to anyone during the round.
    function startRound() external returns (uint256 roundId) {
        if (currentRoundId != 0 && !_rounds[currentRoundId].closed) revert RoundAlreadyActive();
        roundId = ++currentRoundId;
        Round storage r = _rounds[roundId];
        r.target = FHE.randEuint8(DOORS);
        FHE.allowThis(r.target);
        r.startBlock = block.number;
        emit RoundStarted(roundId, block.number);
    }

    /// @notice Submit an encrypted guess (a door number 0-15).
    /// @param encryptedGuess client-encrypted door number (euint8 input)
    /// @param inputProof ZKPoK for the encrypted input
    /// @return guessIndex position of this guess in the round's public order
    function guess(externalEuint8 encryptedGuess, bytes calldata inputProof) external returns (uint16 guessIndex) {
        uint256 roundId = currentRoundId;
        if (roundId == 0) revert NoActiveRound();
        Round storage r = _rounds[roundId];
        if (r.closed) revert RoundClosed();
        if (block.number > r.startBlock + ROUND_BLOCKS) revert RoundExpiredError();
        if (guessesUsed[roundId][msg.sender] >= MAX_GUESSES_PER_PLAYER) revert GuessLimitReached();
        if (r.guessCount >= MAX_GUESSES_PER_ROUND) revert RoundGuessCapReached();

        euint8 g = FHE.fromExternal(encryptedGuess, inputProof);
        // Clamp homomorphically into 0..15 so out-of-range inputs cannot break the game.
        g = FHE.rem(g, DOORS);

        ebool exact = FHE.eq(g, r.target);
        euint8 diff = FHE.select(FHE.ge(g, r.target), FHE.sub(g, r.target), FHE.sub(r.target, g));
        euint8 hint = FHE.select(
            exact,
            FHE.asEuint8(0),
            FHE.select(FHE.le(diff, 2), FHE.asEuint8(1), FHE.select(FHE.le(diff, 5), FHE.asEuint8(2), FHE.asEuint8(3)))
        );

        // The hint is private progress: only the guessing player may decrypt it.
        FHE.allowThis(hint);
        FHE.allow(hint, msg.sender);
        // The exact flag is publicly decryptable by design: it is the fairness proof.
        FHE.allowThis(exact);
        FHE.makePubliclyDecryptable(exact);

        guessIndex = r.guessCount;
        _guesses[roundId].push(Guess({player: msg.sender, hint: hint, exact: exact}));
        r.guessCount++;
        guessesUsed[roundId][msg.sender]++;

        if (!_seenPlayer[msg.sender]) {
            _seenPlayer[msg.sender] = true;
            players.push(msg.sender);
        }
        emit GuessMade(roundId, guessIndex, msg.sender, hint, exact);
    }

    /// @notice Finalize a win. Requires a KMS decryption proof over the exact
    ///         flags of guesses 0..guessIndex showing every earlier flag is
    ///         false and flag `guessIndex` is true. This makes the winner the
    ///         provably-first exact guesser in on-chain order.
    /// @param abiEncodedCleartexts ABI encoding of the booleans in handle order
    /// @param decryptionProof KMS signatures from the relayer public decryption
    function finalizeWin(
        uint256 roundId,
        uint16 guessIndex,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external {
        Round storage r = _rounds[roundId];
        if (roundId == 0 || roundId > currentRoundId) revert NoActiveRound();
        if (r.closed) revert RoundClosed();
        if (guessIndex >= r.guessCount) revert InvalidGuessIndex();

        bytes32[] memory handles = new bytes32[](uint256(guessIndex) + 1);
        for (uint256 i = 0; i <= guessIndex; i++) {
            handles[i] = FHE.toBytes32(_guesses[roundId][i].exact);
        }
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);

        // Verify the cleartext pattern: false...false, true (at guessIndex).
        if (abiEncodedCleartexts.length < (uint256(guessIndex) + 1) * 32) revert NotWinningProof();
        for (uint256 i = 0; i < guessIndex; i++) {
            if (_wordAt(abiEncodedCleartexts, i) != 0) revert NotWinningProof();
        }
        if (_wordAt(abiEncodedCleartexts, guessIndex) != 1) revert NotWinningProof();

        address winner = _guesses[roundId][guessIndex].player;
        // Points reward winning in fewer of your own guesses (100, 90, 80, 70).
        uint256 winnerGuesses = 0;
        for (uint256 i = 0; i <= guessIndex; i++) {
            if (_guesses[roundId][i].player == winner) winnerGuesses++;
        }
        uint256 awarded = 110 - 10 * winnerGuesses;
        points[winner] += awarded;

        r.closed = true;
        r.winner = winner;
        FHE.makePubliclyDecryptable(r.target);
        emit RoundWon(roundId, winner, guessIndex, awarded);
    }

    /// @notice Close a round whose block deadline passed without a winner.
    function closeExpired(uint256 roundId) external {
        Round storage r = _rounds[roundId];
        if (roundId == 0 || roundId > currentRoundId) revert NoActiveRound();
        if (r.closed) revert RoundClosed();
        if (block.number <= r.startBlock + ROUND_BLOCKS) revert RoundExpiredError();
        r.closed = true;
        FHE.makePubliclyDecryptable(r.target);
        emit RoundExpired(roundId);
    }

    /// @notice Publish the revealed target door after the round closed, verified
    ///         against the KMS decryption proof.
    function revealTarget(uint256 roundId, uint8 clearTarget, bytes calldata decryptionProof) external {
        Round storage r = _rounds[roundId];
        if (roundId == 0 || roundId > currentRoundId) revert NoActiveRound();
        if (!r.closed) revert TargetNotRevealable();
        if (r.targetRevealed) revert TargetAlreadyRevealed();
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(r.target);
        FHE.checkSignatures(handles, abi.encode(clearTarget), decryptionProof);
        r.targetRevealed = true;
        r.revealedTarget = clearTarget;
        emit TargetRevealed(roundId, clearTarget);
    }

    // ---- Views ----

    function getRound(
        uint256 roundId
    )
        external
        view
        returns (
            uint256 startBlock,
            uint16 guessCount,
            bool closed,
            address winner,
            bool targetRevealed,
            uint8 revealedTarget,
            bool active
        )
    {
        Round storage r = _rounds[roundId];
        return (
            r.startBlock,
            r.guessCount,
            r.closed,
            r.winner,
            r.targetRevealed,
            r.revealedTarget,
            roundId != 0 && roundId == currentRoundId && !r.closed && block.number <= r.startBlock + ROUND_BLOCKS
        );
    }

    function getGuess(uint256 roundId, uint16 guessIndex) external view returns (address player, euint8 hint, ebool exact) {
        Guess storage g = _guesses[roundId][guessIndex];
        return (g.player, g.hint, g.exact);
    }

    function getTargetHandle(uint256 roundId) external view returns (euint8) {
        return _rounds[roundId].target;
    }

    function getPlayers() external view returns (address[] memory) {
        return players;
    }

    function _wordAt(bytes calldata data, uint256 index) private pure returns (uint256 word) {
        assembly {
            word := calldataload(add(data.offset, mul(index, 32)))
        }
    }
}
