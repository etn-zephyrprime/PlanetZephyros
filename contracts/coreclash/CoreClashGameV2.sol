// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/**
 * @title CoreClashGameV2
 * @notice Two-player NFT card battles, in two modes. Replaces CoreClashTradingCardGame
 *         (0xBB9ec09EAB6D680E2A6c4794C34A9B3C0208fce2).
 *
 * MODES
 *   Staked — both players stake the same amount; the winner takes the pot minus the platform
 *            fee (4% at deploy; half to the marketing wallet, half burned).
 *   League — both players pay a small fixed entry fee into the weekly pot. Battles pay nobody
 *            directly; wins are counted on-chain and after each week (Monday 00:00 UTC) the
 *            top 3 take 60% / 20% / 10% of the pot, 5% is burned and the rest (5%) goes to the
 *            marketing wallet.
 *            Several league tokens (e.g. CORE and CLUB) can run side by side: each has its own
 *            weekly pot, but there is ONE leaderboard, and each place is paid its share of
 *            EVERY token's pot. To keep that fair, entry fees are VALUE-MATCHED: the owner sets
 *            a USD entry price and a price keeper (off-chain oracle) posts each token's USD
 *            price, so a battle costs the same value in any token. Guards: a token whose price
 *            is older than priceMaxAge can't open new league games; a keeper update can move a
 *            price by at most MAX_PRICE_MOVE_BPS (larger corrections need the owner); the fee is
 *            fixed per game at creation. With no USD price set, the owner's manual per-token
 *            fees apply instead.
 *            Ranking: most counted wins, then FEWER league games played, then earliest to
 *            reach their final win. Only the first MAX_COUNTED_WINS_PER_OPPONENT wins against
 *            the same opponent count each week (anti self-play farming). Places nobody filled
 *            roll into the pot of the week being played when the week is finalized.
 *
 * Tokens per battle:
 *   Staked — always one token: player 2 pays exactly what player 1 staked, in the same token
 *            (joinGame only). The winner takes the opponent's stake, so mixing would let an
 *            oracle price decide real payouts; same-token stakes need no price at all.
 *   League — player 2 may pay in ANY open league token (joinLeagueGame), at that token's current
 *            USD-matched entry fee; or in player 1's token and amount (joinGame). Each fee goes
 *            into its own token's pot and nobody takes the opponent's tokens, so a small price
 *            gap between the two fees can't be turned into profit.
 *
 * FLOW (both modes; one wallet transaction per player, no salt handling for anyone)
 *   1. create      — player 1 pays and commits to a HIDDEN team (hash of salt + team).
 *   2. joinGame    — player 2 pays and submits an OPEN team. Player 1 is already locked in,
 *                    so there is nothing for player 2 to counter-pick.
 *   3. revealTeam1 — anyone holding the salt (normally the backend, automatically) opens
 *                    player 1's team. The commit binds player 1's address and ownership is
 *                    checked against player 1, so whoever submits it changes nothing.
 *   4. settle      — anyone submits the resolver's EIP-712-signed result (the battle itself uses
 *                    off-chain metadata + XP bonuses, so it cannot be computed here).
 *
 * SAFETY NETS — nothing can be stuck forever, and no single key can take escrowed funds:
 *   - Player 1 never revealed by the reveal deadline   -> player 2 wins (claimTimeout).
 *     (Otherwise player 1 could see player 2's open team and refuse to reveal a losing team.)
 *   - Revealed but no signed result by deadline+grace  -> both players refunded (claimTimeout).
 *   - Unjoined game                                    -> creator (or owner) cancels, refund.
 *   - League weeks are finalized by anyone, in batches, and prizes are claimable forever.
 *   The owner cannot move escrowed stakes, pots or prizes; rescueExcess only touches tokens
 *   above escrow. The resolver can only choose between the two players (or a tie) on fully
 *   revealed games.
 *
 * Fixes vs V1: unjoined games can no longer be "settled" for 2x stake; nobody can settle a
 * revealed game as a tie before the result exists; commits can't be swapped after the
 * opponent's team is known; cancelled/own games can't be joined; the two teams can't share an
 * NFT; fees are snapshotted per game; the burn share no longer reverts on tokens that refuse
 * transfers to address(0).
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

    /// League weeks start Monday 00:00 UTC (the Unix epoch was a Thursday, so offset 4 days).
    uint256 public constant WEEK = 7 days;
    uint256 public constant WEEK_OFFSET = 4 days;
    uint8 public constant MAX_COUNTED_WINS_PER_OPPONENT = 3;
    uint16 public constant PRIZE_1ST_BPS = 6000;
    uint16 public constant PRIZE_2ND_BPS = 2000;
    uint16 public constant PRIZE_3RD_BPS = 1000;
    /// Burned from every league pot at finalization. The marketing wallet gets what's left
    /// after prizes and burn (5%, plus rounding dust).
    uint16 public constant LEAGUE_BURN_BPS = 500;
    uint8 public constant MAX_LEAGUE_TOKENS = 4; // bounds the per-token loop in week finalization
    uint16 public constant MAX_PRICE_MOVE_BPS = 5000; // keeper updates: at most +/-50% per update
    uint32 public constant MIN_PRICE_MAX_AGE = 1 hours;
    uint32 public constant MAX_PRICE_MAX_AGE = 7 days;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("CoreClash");
    bytes32 private constant VERSION_HASH = keccak256("2");

    bytes32 public constant RESULT_TYPEHASH =
        keccak256("Result(uint256 gameId,address winner,bytes32 commit1,bytes32 team2Hash)");

    // ---------------------------------------------------------------- types

    enum Mode {
        Staked,
        League
    }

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
        uint16 feeBps; // snapshot at creation (Staked; always 0 for League)
        Status status;
        bool team1Revealed;
        address player2;
        uint64 revealDeadline;
        uint32 revealWindow; // snapshot at creation
        address stakeToken;
        Mode mode;
        uint256 stakeAmount; // player 1's stake (Staked) or entry fee (League), in stakeToken
        address stakeToken2; // player 2's token: == stakeToken, except mixed-token league games
        uint256 stakeAmount2; // player 2's payment, in stakeToken2
        bytes32 commit1;
        bytes32 team2Hash;
        address[3] team2Contracts;
        uint256[3] team2Ids;
    }

    struct TokenConfig {
        bool allowed;
        bool burnViaZero; // token treats transfer(address(0)) as a burn (e.g. CORE); else -> DEAD
        uint128 minStake;
        uint128 feeMinPot; // no fee on pots below this
    }

    struct LeagueToken {
        bool listed;
        bool open; // accepting new league games
        uint8 decimals;
        uint64 priceUpdatedAt;
        uint128 manualEntryFee; // used only while leagueEntryUsd == 0
        uint128 usdPrice; // USD per 1 whole token, 1e18-scaled (from the price keeper)
    }

    struct PlayerWeek {
        uint32 wins; // counted wins (per-opponent cap applied)
        uint32 games; // league games settled this week (wins, losses, ties, forfeits)
        uint64 lastWinAt; // when the last counted win landed (tie-break: earlier ranks higher)
        bool listed;
    }

    struct WeekInfo {
        uint32 scanned; // finalization progress through the week's player list
        bool finalized;
        address[3] top;
    }

    // ---------------------------------------------------------------- storage

    Game[] internal _games;

    mapping(address => TokenConfig) public tokenConfig;
    mapping(address => bool) public allowedCollection;
    /// When each collection was last whitelisted / de-whitelisted. Lets player 1 still reveal a team
    /// committed while its collection was whitelisted, even if it was removed mid-game.
    mapping(address => uint64) public collectionAllowedSince;
    mapping(address => uint64) public collectionRemovedAt;
    /// Everything held on behalf of players, per token: unsettled stakes/entries, league pots,
    /// unclaimed prizes. rescueExcess can never dip into it.
    mapping(address => uint256) public escrowed;

    address public resolver;
    /// Receives half of each staked fee and the league's marketing share.
    address public marketingWallet;
    uint16 public feeBps;
    uint32 public revealWindow = 48 hours;

    mapping(address => LeagueToken) public leagueToken;
    /// Every token ever enabled for the league (append-only, so no pot is ever forgotten).
    address[] internal _leagueTokens;
    /// League entry price per player per battle in USD, 1e18-scaled (0.1e18 = $0.10).
    /// 0 = value matching off; each token's manualEntryFee applies.
    uint128 public leagueEntryUsd;
    address public priceKeeper;
    uint32 public priceMaxAge = 1 days;

    mapping(uint256 => WeekInfo) internal _weeks;
    /// week => token => pot
    mapping(uint256 => mapping(address => uint256)) public weekPot;
    mapping(uint256 => address[]) internal _weekPlayers;
    mapping(uint256 => mapping(address => PlayerWeek)) public playerWeek;
    mapping(uint256 => mapping(address => mapping(address => uint8))) public countedWinsVs;
    /// account => token => league prize (or marketing share) waiting to be claimed.
    mapping(address => mapping(address => uint256)) public claimable;

    // ---------------------------------------------------------------- events

    event GameCreated(uint256 indexed gameId, address indexed player1, Mode mode, address stakeToken, uint256 stakeAmount, bytes32 commit1);
    event GameJoined(uint256 indexed gameId, address indexed player2, address token, uint256 amount, address[3] nftContracts, uint256[3] nftIds, uint64 revealDeadline);
    event TeamRevealed(uint256 indexed gameId, address indexed player1, address[3] nftContracts, uint256[3] nftIds);
    event GameSettled(uint256 indexed gameId, address indexed winner, Outcome outcome, uint256 pot, uint256 fee);
    event GameCancelled(uint256 indexed gameId, address indexed by);

    event LeagueResult(uint256 indexed week, uint256 indexed gameId, address indexed winner, bool winCounted);
    event WeekFinalized(uint256 indexed week, address[3] top);
    event WeekPotPaid(uint256 indexed week, address indexed token, uint256 pot, uint256[3] prizes, uint256 burned, uint256 marketingShare, uint256 rolledOver);
    event PrizeClaimed(address indexed account, address indexed token, uint256 amount);

    event ResolverUpdated(address indexed previous, address indexed resolver);
    event MarketingWalletUpdated(address marketingWallet);
    event FeeUpdated(uint16 feeBps);
    event RevealWindowUpdated(uint32 revealWindow);
    event TokenConfigured(address indexed token, bool allowed, bool burnViaZero, uint128 minStake, uint128 feeMinPot);
    event CollectionConfigured(address indexed collection, bool allowed);
    event LeagueTokenConfigured(address indexed token, bool open, uint128 manualEntryFee);
    event LeagueEntryUsdUpdated(uint128 usd);
    event PriceKeeperUpdated(address keeper);
    event PriceMaxAgeUpdated(uint32 maxAge);
    event PriceUpdated(address indexed token, uint128 usdPrice, address by);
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
    error SharedNft();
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
    error LeagueClosed();
    error TooManyLeagueTokens();
    error NotLeagueToken();
    error NotLeagueGame();
    error LeaguePriceStale();
    error PriceMoveTooLarge();
    error NotPriceKeeper();
    error BadPrice();
    error LengthMismatch();
    error BadMaxAge();
    error WeekNotOver();
    error AlreadyFinalized();
    error NothingToClaim();

    // ---------------------------------------------------------------- constructor

    constructor(address owner_, address resolver_, address marketingWallet_) Ownable(owner_) {
        if (resolver_ == address(0) || marketingWallet_ == address(0)) revert ZeroAddress();
        resolver = resolver_;
        marketingWallet = marketingWallet_;
        emit ResolverUpdated(address(0), resolver_);
        emit MarketingWalletUpdated(marketingWallet_);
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

    function teamHash(address[3] memory nftContracts, uint256[3] memory nftIds) public pure returns (bytes32) {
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

    function currentWeek() public view returns (uint256) {
        return weekOf(block.timestamp);
    }

    function weekOf(uint256 timestamp) public pure returns (uint256) {
        return (timestamp - WEEK_OFFSET) / WEEK;
    }

    function weekStart(uint256 week) public pure returns (uint256) {
        return week * WEEK + WEEK_OFFSET;
    }

    function getWeek(uint256 week) external view returns (WeekInfo memory info, uint256 playerCount) {
        return (_weeks[week], _weekPlayers[week].length);
    }

    /// What each player pays for a new league battle in token right now (reverts if closed/stale).
    function entryFeeFor(address token) public view returns (uint256 fee) {
        LeagueToken memory lt = leagueToken[token];
        if (!lt.open) revert LeagueClosed();
        if (leagueEntryUsd == 0) {
            fee = lt.manualEntryFee;
        } else {
            if (lt.usdPrice == 0 || block.timestamp > uint256(lt.priceUpdatedAt) + priceMaxAge) revert LeaguePriceStale();
            fee = (uint256(leagueEntryUsd) * (10 ** lt.decimals)) / lt.usdPrice;
        }
        if (fee == 0) revert LeagueClosed();
    }

    function leagueTokens() external view returns (address[] memory) {
        return _leagueTokens;
    }

    /// Every league token's pot for a week (same order as leagueTokens()).
    function weekPots(uint256 week) external view returns (address[] memory tokens, uint256[] memory pots) {
        tokens = _leagueTokens;
        pots = new uint256[](tokens.length);
        for (uint256 i = 0; i < tokens.length; i++) pots[i] = weekPot[week][tokens[i]];
    }

    function weekPlayers(uint256 week, uint256 offset, uint256 limit) external view returns (address[] memory out) {
        address[] storage all = _weekPlayers[week];
        if (offset >= all.length) return out;
        uint256 end = offset + limit > all.length ? all.length : offset + limit;
        out = new address[](end - offset);
        for (uint256 i = offset; i < end; i++) out[i - offset] = all[i];
    }

    // ---------------------------------------------------------------- game flow

    function createGame(address stakeToken, uint256 stakeAmount, bytes32 commit1)
        external
        nonReentrant
        whenNotPaused
        returns (uint256)
    {
        TokenConfig memory cfg = tokenConfig[stakeToken];
        if (!cfg.allowed) revert TokenNotAllowed();
        if (stakeAmount == 0 || stakeAmount < cfg.minStake) revert StakeTooLow();
        return _create(Mode.Staked, stakeToken, stakeAmount, feeBps, commit1);
    }

    /// League battle in one league token (player 2 will pay the same token and amount).
    function createLeagueGame(address token, bytes32 commit1) external nonReentrant whenNotPaused returns (uint256) {
        return _create(Mode.League, token, entryFeeFor(token), 0, commit1);
    }

    /// Join paying exactly player 1's token and amount (the only way to join a staked game).
    function joinGame(uint256 gameId, address[3] calldata nftContracts, uint256[3] calldata nftIds)
        external
        nonReentrant
        whenNotPaused
    {
        Game storage g = _games[gameId];
        _join(gameId, g, g.stakeToken, g.stakeAmount, nftContracts, nftIds);
    }

    /// Join a LEAGUE game paying in any open league token, at its current USD-matched entry fee.
    function joinLeagueGame(uint256 gameId, address token, address[3] calldata nftContracts, uint256[3] calldata nftIds)
        external
        nonReentrant
        whenNotPaused
    {
        Game storage g = _games[gameId];
        if (g.mode != Mode.League) revert NotLeagueGame();
        _join(gameId, g, token, entryFeeFor(token), nftContracts, nftIds);
    }

    function _join(
        uint256 gameId,
        Game storage g,
        address token,
        uint256 amount,
        address[3] calldata nftContracts,
        uint256[3] calldata nftIds
    ) internal {
        if (g.status != Status.Open) revert BadStatus();
        if (msg.sender == g.player1) revert CannotJoinOwnGame();
        _checkTeam(msg.sender, nftContracts, nftIds, 0);

        _pull(token, msg.sender, amount);

        g.stakeToken2 = token;
        g.stakeAmount2 = amount;
        g.player2 = msg.sender;
        g.team2Contracts = nftContracts;
        g.team2Ids = nftIds;
        g.team2Hash = teamHash(nftContracts, nftIds);
        g.revealDeadline = uint64(block.timestamp) + g.revealWindow;
        g.status = Status.Joined;
        escrowed[token] += amount;

        emit GameJoined(gameId, msg.sender, token, amount, nftContracts, nftIds, g.revealDeadline);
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
        _checkTeam(g.player1, nftContracts, nftIds, g.createdAt);
        // One person can't field the same NFTs on both sides by moving them between wallets.
        for (uint256 i = 0; i < 3; i++) {
            for (uint256 j = 0; j < 3; j++) {
                if (nftContracts[i] == g.team2Contracts[j] && nftIds[i] == g.team2Ids[j]) revert SharedNft();
            }
        }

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

        _resolve(gameId, g, winner);
    }

    /// Fallbacks once the reveal deadline has passed. Anyone may call.
    function claimTimeout(uint256 gameId) external nonReentrant {
        Game storage g = _games[gameId];
        if (g.status != Status.Joined) revert BadStatus();
        if (block.timestamp <= g.revealDeadline) revert TooEarly();

        if (!g.team1Revealed) {
            _resolve(gameId, g, g.player2); // forfeit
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

    // ---------------------------------------------------------------- league weeks

    /// Ranks a finished week. Anyone may call; processes up to maxPlayers per call so a busy
    /// week can be finalized over several transactions. The week's stats are frozen once it
    /// has ended (results settling later count toward the week they settle in).
    function finalizeWeek(uint256 week, uint256 maxPlayers) external nonReentrant {
        if (week >= currentWeek()) revert WeekNotOver();
        WeekInfo storage w = _weeks[week];
        if (w.finalized) revert AlreadyFinalized();

        address[] storage players = _weekPlayers[week];
        uint256 end = w.scanned + maxPlayers;
        if (end > players.length) end = players.length;
        address[3] memory top = w.top;
        for (uint256 i = w.scanned; i < end; i++) {
            _considerForTop(week, players[i], top);
        }
        w.top = top;
        w.scanned = uint32(end);

        if (end == players.length) _distributeWeek(week, w);
    }

    /// Pays out a prize (or the marketing share). Anyone may trigger it for an account — the
    /// tokens always go to that account — so the backend can auto-claim for winners.
    function claimPrize(address account, address token) external nonReentrant {
        uint256 amount = claimable[account][token];
        if (amount == 0) revert NothingToClaim();
        claimable[account][token] = 0;
        escrowed[token] -= amount;
        IERC20(token).safeTransfer(account, amount);
        emit PrizeClaimed(account, token, amount);
    }

    // ---------------------------------------------------------------- admin

    function setResolver(address resolver_) external onlyOwner {
        if (resolver_ == address(0)) revert ZeroAddress();
        emit ResolverUpdated(resolver, resolver_);
        resolver = resolver_;
    }

    /// Takes effect for fees and league shares paid after the call. An already-credited (unclaimed)
    /// league marketing share stays claimable by the wallet it was credited to.
    function setMarketingWallet(address marketingWallet_) external onlyOwner {
        if (marketingWallet_ == address(0)) revert ZeroAddress();
        marketingWallet = marketingWallet_;
        emit MarketingWalletUpdated(marketingWallet_);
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

    /// Whitelist / de-whitelist an NFT collection for teams. Removal applies to new teams at once;
    /// a player 1 team committed while the collection was whitelisted can still be revealed.
    function setCollection(address collection, bool allowed) external onlyOwner {
        if (collection == address(0)) revert ZeroAddress();
        if (allowed && !allowedCollection[collection]) collectionAllowedSince[collection] = uint64(block.timestamp);
        if (!allowed && allowedCollection[collection]) collectionRemovedAt[collection] = uint64(block.timestamp);
        allowedCollection[collection] = allowed;
        emit CollectionConfigured(collection, allowed);
    }

    /// Adds a league token or opens/closes it. manualEntryFee is only used while leagueEntryUsd
    /// is 0. Closing only stops new league games; existing ones settle and pots are still paid.
    /// A token stays on the list once added (at most MAX_LEAGUE_TOKENS).
    function configureLeagueToken(address token, bool open, uint128 manualEntryFee) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        LeagueToken storage lt = leagueToken[token];
        if (!lt.listed) {
            if (_leagueTokens.length >= MAX_LEAGUE_TOKENS) revert TooManyLeagueTokens();
            lt.listed = true;
            lt.decimals = IERC20Metadata(token).decimals();
            _leagueTokens.push(token);
        }
        lt.open = open;
        lt.manualEntryFee = manualEntryFee;
        emit LeagueTokenConfigured(token, open, manualEntryFee);
    }

    /// USD entry price per player per battle (1e18-scaled); 0 switches back to manual fees.
    function setLeagueEntryUsd(uint128 usd) external onlyOwner {
        leagueEntryUsd = usd;
        emit LeagueEntryUsdUpdated(usd);
    }

    function setPriceKeeper(address keeper) external onlyOwner {
        priceKeeper = keeper; // address(0) = only the owner can post prices
        emit PriceKeeperUpdated(keeper);
    }

    function setPriceMaxAge(uint32 maxAge) external onlyOwner {
        if (maxAge < MIN_PRICE_MAX_AGE || maxAge > MAX_PRICE_MAX_AGE) revert BadMaxAge();
        priceMaxAge = maxAge;
        emit PriceMaxAgeUpdated(maxAge);
    }

    /// Posts USD prices (USD per 1 whole token, 1e18-scaled). The keeper may move each price at
    /// most MAX_PRICE_MOVE_BPS per update; the owner may set any price (first price, corrections).
    function updatePrices(address[] calldata tokens, uint128[] calldata usdPrices) external {
        bool isOwner = msg.sender == owner();
        if (!isOwner && (msg.sender != priceKeeper || priceKeeper == address(0))) revert NotPriceKeeper();
        if (tokens.length != usdPrices.length) revert LengthMismatch();
        for (uint256 i = 0; i < tokens.length; i++) {
            LeagueToken storage lt = leagueToken[tokens[i]];
            if (!lt.listed) revert NotLeagueToken();
            uint256 p = usdPrices[i];
            if (p == 0) revert BadPrice();
            if (!isOwner) {
                uint256 old = lt.usdPrice;
                if (old == 0) revert PriceMoveTooLarge(); // first price comes from the owner
                uint256 maxMove = (old * MAX_PRICE_MOVE_BPS) / 10_000;
                if (p > old + maxMove || p + maxMove < old) revert PriceMoveTooLarge();
            }
            lt.usdPrice = usdPrices[i];
            lt.priceUpdatedAt = uint64(block.timestamp);
            emit PriceUpdated(tokens[i], usdPrices[i], msg.sender);
        }
    }

    /// Pauses new games (create/join) only. Reveals, settlement, timeouts, cancels, week
    /// finalization and prize claims keep working.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// Recover tokens sent here by mistake. Can never touch escrowed stakes, pots or prizes.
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

    // ---------------------------------------------------------------- internal: games

    function _create(Mode mode, address token, uint256 amount, uint16 gameFeeBps, bytes32 commit1)
        internal
        returns (uint256 gameId)
    {
        if (commit1 == bytes32(0)) revert EmptyCommit();
        _pull(token, msg.sender, amount);

        gameId = _games.length;
        Game storage g = _games.push();
        g.player1 = msg.sender;
        g.createdAt = uint64(block.timestamp);
        g.feeBps = gameFeeBps;
        g.status = Status.Open;
        g.revealWindow = revealWindow;
        g.stakeToken = token;
        g.mode = mode;
        g.stakeAmount = amount;
        g.commit1 = commit1;
        escrowed[token] += amount;

        emit GameCreated(gameId, msg.sender, mode, token, amount, commit1);
    }

    function _pull(address token, address from, uint256 amount) internal {
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(from, address(this), amount);
        if (IERC20(token).balanceOf(address(this)) - before != amount) revert FeeOnTransferToken();
    }

    /// committedAt != 0: also accept a collection removed from the whitelist after that time, if it
    /// was already whitelisted at that time (player 1's team, committed at game creation).
    function _checkTeam(address player, address[3] calldata nftContracts, uint256[3] calldata nftIds, uint64 committedAt)
        internal
        view
    {
        for (uint256 i = 0; i < 3; i++) {
            address c = nftContracts[i];
            if (!allowedCollection[c]) {
                bool grandfathered = committedAt != 0 && collectionRemovedAt[c] > committedAt
                    && collectionAllowedSince[c] <= committedAt && collectionAllowedSince[c] != 0;
                if (!grandfathered) revert CollectionNotAllowed();
            }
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
        escrowed[g.stakeToken] -= g.stakeAmount;
        escrowed[g.stakeToken2] -= g.stakeAmount2;
        IERC20(g.stakeToken).safeTransfer(g.player1, g.stakeAmount);
        IERC20(g.stakeToken2).safeTransfer(g.player2, g.stakeAmount2);
        emit GameSettled(gameId, address(0), Outcome.Refund, g.stakeToken == g.stakeToken2 ? g.stakeAmount + g.stakeAmount2 : 0, 0);
    }

    function _resolve(uint256 gameId, Game storage g, address winner) internal {
        g.status = Status.Settled;
        Outcome outcome = winner == address(0)
            ? Outcome.Tie
            : (winner == g.player2 && !g.team1Revealed ? Outcome.Forfeit : Outcome.Win);

        if (g.mode == Mode.League) {
            _recordLeague(gameId, g, winner);
            // pot reported only for single-token games (a CORE + CLUB sum would be meaningless)
            emit GameSettled(gameId, winner, outcome, g.stakeToken == g.stakeToken2 ? g.stakeAmount + g.stakeAmount2 : 0, 0);
        } else {
            _payoutStaked(gameId, g, winner, outcome);
        }
    }

    function _payoutStaked(uint256 gameId, Game storage g, address winner, Outcome outcome) internal {
        IERC20 token = IERC20(g.stakeToken);
        uint256 pot = g.stakeAmount * 2;
        escrowed[g.stakeToken] -= pot;

        uint256 fee;
        TokenConfig memory cfg = tokenConfig[g.stakeToken];
        if (g.feeBps > 0 && pot >= cfg.feeMinPot) {
            fee = (pot * g.feeBps) / 10_000;
            if (fee > 0) {
                uint256 marketingShare = fee / 2;
                uint256 burnShare = fee - marketingShare;
                if (marketingShare > 0) token.safeTransfer(marketingWallet, marketingShare);
                _burn(g.stakeToken, cfg.burnViaZero, burnShare);
            }
        }

        uint256 payout = pot - fee;
        if (winner == address(0)) {
            uint256 half = payout / 2;
            token.safeTransfer(g.player1, half);
            token.safeTransfer(g.player2, payout - half);
        } else {
            token.safeTransfer(winner, payout);
        }
        emit GameSettled(gameId, winner, outcome, pot, fee);
    }

    // ---------------------------------------------------------------- internal: league

    /// Both entries move from game escrow into the current week's pot (still escrowed).
    function _recordLeague(uint256 gameId, Game storage g, address winner) internal {
        uint256 week = currentWeek();
        weekPot[week][g.stakeToken] += g.stakeAmount;
        weekPot[week][g.stakeToken2] += g.stakeAmount2;

        PlayerWeek storage p1 = _touchPlayer(week, g.player1);
        PlayerWeek storage p2 = _touchPlayer(week, g.player2);
        p1.games += 1;
        p2.games += 1;

        bool counted;
        if (winner != address(0)) {
            address loser = winner == g.player1 ? g.player2 : g.player1;
            uint8 already = countedWinsVs[week][winner][loser];
            if (already < MAX_COUNTED_WINS_PER_OPPONENT) {
                countedWinsVs[week][winner][loser] = already + 1;
                PlayerWeek storage w = winner == g.player1 ? p1 : p2;
                w.wins += 1;
                w.lastWinAt = uint64(block.timestamp);
                counted = true;
            }
        }
        emit LeagueResult(week, gameId, winner, counted);
    }

    function _touchPlayer(uint256 week, address player) internal returns (PlayerWeek storage p) {
        p = playerWeek[week][player];
        if (!p.listed) {
            p.listed = true;
            _weekPlayers[week].push(player);
        }
    }

    /// a ranks strictly above b: more wins, then fewer games, then earlier last win.
    /// Fully equal players keep their earlier list position (first to play that week).
    function _ranksAbove(PlayerWeek storage a, PlayerWeek storage b) internal view returns (bool) {
        if (a.wins != b.wins) return a.wins > b.wins;
        if (a.games != b.games) return a.games < b.games;
        return a.lastWinAt < b.lastWinAt;
    }

    function _considerForTop(uint256 week, address player, address[3] memory top) internal view {
        PlayerWeek storage p = playerWeek[week][player];
        if (p.wins == 0) return;
        for (uint256 pos = 0; pos < 3; pos++) {
            if (top[pos] == address(0) || _ranksAbove(p, playerWeek[week][top[pos]])) {
                for (uint256 k = 2; k > pos; k--) top[k] = top[k - 1];
                top[pos] = player;
                return;
            }
        }
    }

    function _distributeWeek(uint256 week, WeekInfo storage w) internal {
        w.finalized = true;
        address[3] memory top = w.top;
        uint256 nowWeek = currentWeek();
        for (uint256 t = 0; t < _leagueTokens.length; t++) {
            address token = _leagueTokens[t];
            uint256 pot = weekPot[week][token];
            if (pot == 0) continue;
            _payPot(week, token, pot, top, nowWeek);
        }
        emit WeekFinalized(week, top);
    }

    function _payPot(uint256 week, address token, uint256 pot, address[3] memory top, uint256 nowWeek) internal {
        uint16[3] memory bps = [PRIZE_1ST_BPS, PRIZE_2ND_BPS, PRIZE_3RD_BPS];
        uint256[3] memory prizes;
        uint256 rolled;
        uint256 paid;
        for (uint256 i = 0; i < 3; i++) {
            uint256 share = (pot * bps[i]) / 10_000;
            paid += share;
            if (top[i] != address(0)) {
                prizes[i] = share;
                claimable[top[i]][token] += share;
            } else {
                rolled += share;
            }
        }
        uint256 burned = (pot * LEAGUE_BURN_BPS) / 10_000;
        uint256 marketingShare = pot - paid - burned;
        if (marketingShare > 0) claimable[marketingWallet][token] += marketingShare;
        // Unfilled places roll into the week being played now (never an already-finalized one).
        if (rolled > 0) weekPot[nowWeek][token] += rolled;
        if (burned > 0) {
            escrowed[token] -= burned;
            _burn(token, tokenConfig[token].burnViaZero, burned);
        }
        emit WeekPotPaid(week, token, pot, prizes, burned, marketingShare, rolled);
    }

    // ---------------------------------------------------------------- internal: burn

    /// Burns `amount` of `token`: transfer(address(0)) for tokens that treat it as a burn (CORE),
    /// otherwise to the DEAD address (CLUB). If a token configured as burnViaZero ever refuses the
    /// zero-address transfer, it falls back to DEAD instead of reverting, so a misconfigured token
    /// can never block a settlement or a week's finalization.
    function _burn(address token, bool viaZero, uint256 amount) internal {
        if (amount == 0) return;
        if (viaZero) {
            (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transfer, (address(0), amount)));
            if (ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (bool))))) return;
        }
        IERC20(token).safeTransfer(DEAD, amount);
    }
}
