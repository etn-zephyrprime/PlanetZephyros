// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/**
 * @title CoreClashGameV2
 * @notice Two-player staked NFT card battles. Replaces CoreClashTradingCardGame
 *         (0xBB9ec09EAB6D680E2A6c4794C34A9B3C0208fce2).
 *
 * Flow (one wallet transaction per player, no salt handling for anyone):
 *   1. createGame  — player 1 stakes and commits to a HIDDEN team (hash of salt + team).
 *   2. joinGame    — player 2 stakes and submits an OPEN team. Player 1 is already locked in,
 *                    so there is nothing for player 2 to counter-pick, and hiding is pointless.
 *   3. revealTeam1 — anyone holding the salt (normally the backend, automatically) opens
 *                    player 1's team. The commit binds player 1's address and ownership is
 *                    checked against player 1, so whoever submits it changes nothing.
 *   4. settle      — anyone submits the resolver's EIP-712-signed result (the battle itself uses
 *                    off-chain metadata + XP bonuses, so it cannot be computed here).
 *
 * Safety nets — no stake can be stuck forever, and no single key can take escrowed funds:
 *   - Player 1 never revealed by the reveal deadline   -> player 2 wins (claimTimeout).
 *     (Otherwise player 1 could see player 2's open team and refuse to reveal a losing team.)
 *   - Revealed but no signed result by deadline+grace  -> both stakes refunded (claimTimeout).
 *   - Unjoined game                                    -> creator (or owner) cancels, refund.
 *   The owner cannot move escrowed stakes; rescueExcess only touches tokens above escrow.
 *   The resolver can only choose between the two players (or a tie) on fully revealed games.
 *
 * Fixes vs V1: unjoined games can no longer be "settled" for 2x stake; nobody can settle a
 * revealed game as a tie before the result exists; commits can't be swapped after the
 * opponent's team is known; cancelled/own games can't be joined; fees are snapshotted per game;
 * the burn share no longer reverts on tokens that refuse transfers to address(0).
 *
 * Team rules that need NFT metadata (restricted rarities, stats) are enforced by the resolver:
 * a team that breaks them forfeits.
 */
// EIP-712 is built by hand below rather than via OZ's EIP712: in OZ 5.6 that pulls in
// MessageHashUtils -> Strings -> Bytes, which uses MCOPY, and Electroneum's EVM is London.
contract CoreClashGameV2 is Ownable2Step, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------- constants

    uint16 public constant MAX_FEE_BPS = 1000; // 10%
    uint32 public constant MIN_REVEAL_WINDOW = 1 hours;
    uint32 public constant MAX_REVEAL_WINDOW = 7 days;
    /// Time after the reveal deadline for the resolver's result before both players can refund.
    uint32 public constant RESULT_GRACE = 7 days;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("CoreClash");
    bytes32 private constant VERSION_HASH = keccak256("2");

    bytes32 public constant RESULT_TYPEHASH =
        keccak256("Result(uint256 gameId,address winner,bytes32 commit1,bytes32 team2Hash)");

    // ---------------------------------------------------------------- types

    enum Status {
        None,
        Open, // created, waiting for player 2
        Joined, // player 2 in, waiting for player 1's reveal and/or the result
        Settled, // paid out (win, tie or refund)
        Cancelled // unjoined game refunded to player 1
    }

    enum Outcome {
        Win,
        Tie,
        Refund,
        Forfeit // player 1 failed to reveal in time
    }

    struct Game {
        address player1;
        uint64 createdAt;
        uint16 feeBps; // snapshot at creation
        Status status;
        bool team1Revealed;
        address player2;
        uint64 revealDeadline;
        uint32 revealWindow; // snapshot at creation
        address stakeToken;
        uint256 stakeAmount;
        bytes32 commit1;
        bytes32 team2Hash;
    }

    struct TokenConfig {
        bool allowed;
        bool burnViaZero; // token treats transfer(address(0)) as a burn (e.g. CORE); else -> DEAD
        uint128 minStake;
        uint128 feeMinPot; // no fee on pots below this
    }

    // ---------------------------------------------------------------- storage

    Game[] internal _games;

    mapping(address => TokenConfig) public tokenConfig;
    mapping(address => bool) public allowedCollection;
    /// Stakes currently held for unsettled games, per token.
    mapping(address => uint256) public escrowed;

    address public resolver;
    address public teamWallet;
    address public hostWallet;
    uint16 public feeBps;
    uint32 public revealWindow = 48 hours;

    // ---------------------------------------------------------------- events

    event GameCreated(uint256 indexed gameId, address indexed player1, address indexed stakeToken, uint256 stakeAmount, bytes32 commit1);
    event GameJoined(uint256 indexed gameId, address indexed player2, address[3] nftContracts, uint256[3] nftIds, uint64 revealDeadline);
    event TeamRevealed(uint256 indexed gameId, address indexed player1, address[3] nftContracts, uint256[3] nftIds);
    event GameSettled(uint256 indexed gameId, address indexed winner, Outcome outcome, uint256 pot, uint256 fee);
    event GameCancelled(uint256 indexed gameId, address indexed by);

    event ResolverUpdated(address indexed previous, address indexed resolver);
    event WalletsUpdated(address teamWallet, address hostWallet);
    event FeeUpdated(uint16 feeBps);
    event RevealWindowUpdated(uint32 revealWindow);
    event TokenConfigured(address indexed token, bool allowed, bool burnViaZero, uint128 minStake, uint128 feeMinPot);
    event CollectionConfigured(address indexed collection, bool allowed);
    event ExcessRescued(address indexed token, address indexed to, uint256 amount);

    // ---------------------------------------------------------------- errors

    error ZeroAddress();
    error TokenNotAllowed();
    error StakeTooLow();
    error FeeOnTransferToken();
    error EmptyCommit();
    error BadStatus();
    error NotPlayer1();
    error CannotJoinOwnGame();
    error CollectionNotAllowed();
    error DuplicateNft();
    error NotNftOwner();
    error RevealClosed();
    error BadReveal();
    error NotRevealed();
    error BadWinner();
    error BadSignature();
    error TooEarly();
    error FeeTooHigh();
    error BadRevealWindow();
    error NothingToRescue();

    // ---------------------------------------------------------------- constructor

    constructor(address owner_, address resolver_, address teamWallet_, address hostWallet_)
        Ownable(owner_)
    {
        if (resolver_ == address(0) || teamWallet_ == address(0) || hostWallet_ == address(0)) revert ZeroAddress();
        resolver = resolver_;
        teamWallet = teamWallet_;
        hostWallet = hostWallet_;
        emit ResolverUpdated(address(0), resolver_);
        emit WalletsUpdated(teamWallet_, hostWallet_);
        emit RevealWindowUpdated(revealWindow);
    }

    // ---------------------------------------------------------------- views

    function gamesLength() external view returns (uint256) {
        return _games.length;
    }

    function getGame(uint256 gameId) external view returns (Game memory) {
        return _games[gameId];
    }

    /// Player 1's commit. Binds chain, this contract and the player, so a commit can't be
    /// reused elsewhere or by anyone else. Frontend: AbiCoder.encode of the same tuple.
    function computeCommit(
        address player,
        uint256 salt,
        address[3] calldata nftContracts,
        uint256[3] calldata nftIds
    ) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), player, salt, nftContracts, nftIds));
    }

    function teamHash(address[3] calldata nftContracts, uint256[3] calldata nftIds) public pure returns (bytes32) {
        return keccak256(abi.encode(nftContracts, nftIds));
    }

    /// EIP-712 digest the resolver signs for a result.
    function resultDigest(uint256 gameId, address winner) public view returns (bytes32) {
        Game storage g = _games[gameId];
        bytes32 structHash = keccak256(abi.encode(RESULT_TYPEHASH, gameId, winner, g.commit1, g.team2Hash));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// Recomputed per call (cheap) so it is always correct for the current chain id.
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    // ---------------------------------------------------------------- game flow

    function createGame(address stakeToken, uint256 stakeAmount, bytes32 commit1)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 gameId)
    {
        TokenConfig memory cfg = tokenConfig[stakeToken];
        if (!cfg.allowed) revert TokenNotAllowed();
        if (stakeAmount == 0 || stakeAmount < cfg.minStake) revert StakeTooLow();
        if (commit1 == bytes32(0)) revert EmptyCommit();

        _pull(stakeToken, msg.sender, stakeAmount);

        gameId = _games.length;
        _games.push(
            Game({
                player1: msg.sender,
                createdAt: uint64(block.timestamp),
                feeBps: feeBps,
                status: Status.Open,
                team1Revealed: false,
                player2: address(0),
                revealDeadline: 0,
                revealWindow: revealWindow,
                stakeToken: stakeToken,
                stakeAmount: stakeAmount,
                commit1: commit1,
                team2Hash: bytes32(0)
            })
        );
        escrowed[stakeToken] += stakeAmount;

        emit GameCreated(gameId, msg.sender, stakeToken, stakeAmount, commit1);
    }

    function joinGame(uint256 gameId, address[3] calldata nftContracts, uint256[3] calldata nftIds)
        external
        nonReentrant
        whenNotPaused
    {
        Game storage g = _games[gameId];
        if (g.status != Status.Open) revert BadStatus();
        if (msg.sender == g.player1) revert CannotJoinOwnGame();
        _checkTeam(msg.sender, nftContracts, nftIds);

        _pull(g.stakeToken, msg.sender, g.stakeAmount);

        g.player2 = msg.sender;
        g.team2Hash = teamHash(nftContracts, nftIds);
        g.revealDeadline = uint64(block.timestamp) + g.revealWindow;
        g.status = Status.Joined;
        escrowed[g.stakeToken] += g.stakeAmount;

        emit GameJoined(gameId, msg.sender, nftContracts, nftIds, g.revealDeadline);
    }

    /// Callable by anyone holding the salt — normally the backend, right after the join.
    function revealTeam1(
        uint256 gameId,
        uint256 salt,
        address[3] calldata nftContracts,
        uint256[3] calldata nftIds
    ) external nonReentrant {
        Game storage g = _games[gameId];
        if (g.status != Status.Joined || g.team1Revealed) revert BadStatus();
        if (block.timestamp > g.revealDeadline) revert RevealClosed();
        if (computeCommit(g.player1, salt, nftContracts, nftIds) != g.commit1) revert BadReveal();
        _checkTeam(g.player1, nftContracts, nftIds);

        g.team1Revealed = true;
        emit TeamRevealed(gameId, g.player1, nftContracts, nftIds);
    }

    /// Settle with the resolver's signed result. winner = player1, player2, or address(0) for a tie.
    function settle(uint256 gameId, address winner, bytes calldata signature) external nonReentrant {
        Game storage g = _games[gameId];
        if (g.status != Status.Joined) revert BadStatus();
        if (!g.team1Revealed) revert NotRevealed();
        if (winner != g.player1 && winner != g.player2 && winner != address(0)) revert BadWinner();
        if (ECDSA.recover(resultDigest(gameId, winner), signature) != resolver) revert BadSignature();

        _payout(gameId, g, winner);
    }

    /// Fallbacks once the reveal deadline has passed. Anyone may call.
    function claimTimeout(uint256 gameId) external nonReentrant {
        Game storage g = _games[gameId];
        if (g.status != Status.Joined) revert BadStatus();
        if (block.timestamp <= g.revealDeadline) revert TooEarly();

        if (!g.team1Revealed) {
            _payout(gameId, g, g.player2); // forfeit
        } else {
            if (block.timestamp <= uint256(g.revealDeadline) + RESULT_GRACE) revert TooEarly();
            _refundBoth(gameId, g);
        }
    }

    function cancelUnjoinedGame(uint256 gameId) external nonReentrant {
        Game storage g = _games[gameId];
        if (msg.sender != g.player1) revert NotPlayer1();
        _cancel(gameId, g);
    }

    function forceCancelUnjoinedGame(uint256 gameId) external onlyOwner nonReentrant {
        _cancel(gameId, _games[gameId]);
    }

    // ---------------------------------------------------------------- admin

    function setResolver(address resolver_) external onlyOwner {
        if (resolver_ == address(0)) revert ZeroAddress();
        emit ResolverUpdated(resolver, resolver_);
        resolver = resolver_;
    }

    function setWallets(address teamWallet_, address hostWallet_) external onlyOwner {
        if (teamWallet_ == address(0) || hostWallet_ == address(0)) revert ZeroAddress();
        teamWallet = teamWallet_;
        hostWallet = hostWallet_;
        emit WalletsUpdated(teamWallet_, hostWallet_);
    }

    /// Applies to games created after the call only.
    function setFeeBps(uint16 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        feeBps = feeBps_;
        emit FeeUpdated(feeBps_);
    }

    /// Applies to games created after the call only.
    function setRevealWindow(uint32 revealWindow_) external onlyOwner {
        if (revealWindow_ < MIN_REVEAL_WINDOW || revealWindow_ > MAX_REVEAL_WINDOW) revert BadRevealWindow();
        revealWindow = revealWindow_;
        emit RevealWindowUpdated(revealWindow_);
    }

    /// Disallowing a token only blocks new games; existing games still settle normally.
    function configureToken(address token, bool allowed, bool burnViaZero, uint128 minStake, uint128 feeMinPot)
        external
        onlyOwner
    {
        if (token == address(0)) revert ZeroAddress();
        tokenConfig[token] = TokenConfig(allowed, burnViaZero, minStake, feeMinPot);
        emit TokenConfigured(token, allowed, burnViaZero, minStake, feeMinPot);
    }

    function setCollection(address collection, bool allowed) external onlyOwner {
        if (collection == address(0)) revert ZeroAddress();
        allowedCollection[collection] = allowed;
        emit CollectionConfigured(collection, allowed);
    }

    /// Pauses new games (create/join) only. Reveals, settlement, timeouts and cancels keep working.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// Recover tokens sent here by mistake. Can never touch escrowed stakes.
    function rescueExcess(address token, address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 bal = IERC20(token).balanceOf(address(this));
        uint256 locked = escrowed[token];
        if (bal <= locked) revert NothingToRescue();
        uint256 amount = bal - locked;
        IERC20(token).safeTransfer(to, amount);
        emit ExcessRescued(token, to, amount);
    }

    /// Ownership can't be renounced: config (resolver rotation, pause) must stay manageable.
    function renounceOwnership() public pure override {
        revert();
    }

    // ---------------------------------------------------------------- internal

    function _pull(address token, address from, uint256 amount) internal {
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(from, address(this), amount);
        if (IERC20(token).balanceOf(address(this)) - before != amount) revert FeeOnTransferToken();
    }

    function _checkTeam(address player, address[3] calldata nftContracts, uint256[3] calldata nftIds) internal view {
        for (uint256 i = 0; i < 3; i++) {
            if (!allowedCollection[nftContracts[i]]) revert CollectionNotAllowed();
            for (uint256 j = 0; j < i; j++) {
                if (nftContracts[i] == nftContracts[j] && nftIds[i] == nftIds[j]) revert DuplicateNft();
            }
            if (IERC721(nftContracts[i]).ownerOf(nftIds[i]) != player) revert NotNftOwner();
        }
    }

    function _cancel(uint256 gameId, Game storage g) internal {
        if (g.status != Status.Open) revert BadStatus();
        g.status = Status.Cancelled;
        escrowed[g.stakeToken] -= g.stakeAmount;
        IERC20(g.stakeToken).safeTransfer(g.player1, g.stakeAmount);
        emit GameCancelled(gameId, msg.sender);
    }

    function _refundBoth(uint256 gameId, Game storage g) internal {
        g.status = Status.Settled;
        IERC20 token = IERC20(g.stakeToken);
        escrowed[g.stakeToken] -= g.stakeAmount * 2;
        token.safeTransfer(g.player1, g.stakeAmount);
        token.safeTransfer(g.player2, g.stakeAmount);
        emit GameSettled(gameId, address(0), Outcome.Refund, g.stakeAmount * 2, 0);
    }

    function _payout(uint256 gameId, Game storage g, address winner) internal {
        g.status = Status.Settled;
        IERC20 token = IERC20(g.stakeToken);
        uint256 pot = g.stakeAmount * 2;
        escrowed[g.stakeToken] -= pot;

        uint256 fee;
        TokenConfig memory cfg = tokenConfig[g.stakeToken];
        if (g.feeBps > 0 && pot >= cfg.feeMinPot) {
            fee = (pot * g.feeBps) / 10_000;
            if (fee > 0) {
                uint256 teamShare = (fee * 2) / 5;
                uint256 hostShare = (fee * 2) / 5;
                uint256 burnShare = fee - teamShare - hostShare;
                if (teamShare > 0) token.safeTransfer(teamWallet, teamShare);
                if (hostShare > 0) token.safeTransfer(hostWallet, hostShare);
                if (burnShare > 0) token.safeTransfer(cfg.burnViaZero ? address(0) : DEAD, burnShare);
            }
        }

        uint256 payout = pot - fee;
        Outcome outcome;
        if (winner == address(0)) {
            uint256 half = payout / 2;
            token.safeTransfer(g.player1, half);
            token.safeTransfer(g.player2, payout - half);
            outcome = Outcome.Tie;
        } else {
            token.safeTransfer(winner, payout);
            outcome = (winner == g.player2 && !g.team1Revealed) ? Outcome.Forfeit : Outcome.Win;
        }
        emit GameSettled(gameId, winner, outcome, pot, fee);
    }
}
