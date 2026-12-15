// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC721/IERC721.sol";

import "../subnames/interfaces/INameWrapperLite.sol";
import "../subnames/interfaces/IUniswapV2Router02Lite.sol";
import "../subnames/interfaces/IBurnableERC20.sol";
import "./interfaces/IMarketplaceLite.sol";
import "./interfaces/IV3SwapRouterLite.sol";

/// @notice ArgusV2: PlanetZephyros PnL statement V2 (UUPS). Pricing, payments, escrow and memberships
/// (Phase 2); burn registry, swap routing, split and refund (Phase 3).
contract ArgusV2 is Initializable, UUPSUpgradeable, OwnableUpgradeable {
    using SafeERC20 for IERC20;

    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;

    address public constant NATIVE = address(0);
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant BPS = 10_000;
    uint256 public constant SECONDS_PER_MONTH = 30 days;
    uint256 public constant SECONDS_PER_YEAR = 365 days;
    uint256 public constant MAX_PERIODS_PER_PURCHASE = 12;
    uint256 public constant MAX_BURN_TOKENS = 10;
    uint256 public constant MAX_SWAP_PATH = 4;
    uint16 public constant INITIAL_DEV_SHARE_BPS = 5000;
    uint16 public constant MAX_DEV_SHARE_BPS = 5000;

    struct PayToken {
        bool enabled;
        uint256 membershipPricePerMonth;
        uint256 annualMembershipPricePerYear;
        uint256 pnlPricePerPeriod;
    }

    enum PeriodType {
        CalendarYear,
        UKStyle,
        AUStyle,
        USStyle
    }

    struct PeriodClaim {
        PeriodType periodType;
        uint16 year;
        uint64 periodEnd;
    }

    enum BurnMethod {
        BURN_FUNCTION,
        DEAD_ADDRESS
    }

    /// @dev A token is registered iff bps > 0 (setBurnTokens rejects zero bps).
    struct BurnToken {
        uint16 bps;
        BurnMethod method;
    }

    address public operator;

    /// @notice Per-token prices. NATIVE (address(0)) is ETN.
    mapping(address => PayToken) public payTokens;

    address public coreToken;

    /// @notice Extra discount applied when paying in coreToken. Stacks on top of every other discount.
    uint16 public coreDiscountBps;

    /// @notice Amount held for PnL periods and memberships, per pay token. Split/refund draws from this (Phase 3).
    mapping(address => uint256) public escrowed;

    mapping(address => uint256) public membershipExpiry;
    mapping(address => uint256) public annualMembershipExpiry;

    mapping(address => bool) public whitelisted;
    address public erevosShares;
    bool public erevosDiscountEnabled;
    address public marketplace;
    address public nameWrapper;
    bool public activatedDomainDiscountEnabled;

    address payable public splitDestination;
    bool public paused;

    uint256 private _status;

    address public swapRouter;
    uint16 public devShareBps;
    address[] public burnTokenList;
    mapping(address => BurnToken) public burnTokens;
    mapping(address => mapping(address => address[])) private _swapPaths;
    mapping(address => uint256) public totalBurned;

    /// @notice Slices that failed to swap, in pay-token units, keyed by pay token then burn token.
    mapping(address => mapping(address => uint256)) public pendingBurn;
    mapping(address => uint256) public pendingBurnByPayToken;
    mapping(address => uint256) public pendingBurnByBurnToken;

    // ---- V3 final hop (added in the V3-route upgrade; takes 2 slots from __gap) ----

    /// @notice Uniswap V3 SwapRouter02-style router used for a route's final hop.
    address public v3Router;

    /// @notice Fee tier of a route's V3 final hop, keyed by pay token then burn token. 0 means the
    /// route is V2-only (the original behaviour). When non-zero, _swapPaths holds the V2 prefix
    /// ending at the hop token (or is empty, and the V3 hop starts from the pay token itself).
    mapping(address => mapping(address => uint24)) public v3HopFee;

    uint256[48] private __gap;

    event MembershipPurchased(
        address indexed subscriber,
        address indexed payToken,
        uint256 numMonths,
        uint256 paid,
        uint256 newExpiry
    );
    event AnnualMembershipPurchased(
        address indexed subscriber,
        address indexed payToken,
        uint256 numYears,
        uint256 paid,
        uint256 newExpiry
    );
    event PnlPeriodPurchased(
        address indexed payer,
        address indexed trackedWallet,
        address indexed payToken,
        PeriodType periodType,
        uint16 year,
        uint64 periodEnd,
        uint256 amountPaid
    );
    event PayTokenUpdated(
        address indexed token,
        bool enabled,
        uint256 membershipPricePerMonth,
        uint256 annualMembershipPricePerYear,
        uint256 pnlPricePerPeriod
    );
    event PayTokenEnabledUpdated(address indexed token, bool enabled);
    event CoreTokenUpdated(address coreToken);
    event CoreDiscountBpsUpdated(uint16 coreDiscountBps);
    event OperatorUpdated(address operator);
    event SplitDestinationUpdated(address splitDestination);
    event PausedUpdated(bool paused);
    event WhitelistUpdated(address indexed who, bool whitelisted);
    event ErevosSharesUpdated(address erevosShares);
    event ErevosDiscountEnabledUpdated(bool enabled);
    event MarketplaceUpdated(address marketplace);
    event NameWrapperUpdated(address nameWrapper);
    event ActivatedDomainDiscountEnabledUpdated(bool enabled);
    event SwapRouterUpdated(address swapRouter);
    event SwapPathUpdated(address indexed payToken, address indexed burnToken, address[] path);
    event V3RouterUpdated(address v3Router);
    event V3RouteUpdated(address indexed payToken, address indexed burnToken, address[] v2Path, uint24 v3Fee);
    event DevShareBpsUpdated(uint16 devShareBps);
    event BurnTokensUpdated(address[] tokens, uint16[] bps, BurnMethod[] methods);
    event BurnExecuted(
        address indexed burnToken,
        address indexed payToken,
        uint256 amountIn,
        uint256 burned,
        BurnMethod method
    );
    event BurnSliceFailed(address indexed payToken, address indexed burnToken, uint256 amount);
    event PnlPeriodSplitExecuted(
        address indexed operator,
        address indexed payToken,
        uint256 amount,
        uint256 devAmount,
        address splitDestination
    );
    event PnlPeriodRefunded(address indexed operator, address indexed payToken, address indexed to, uint256 amount);
    event TokensRescued(address indexed token, address indexed to, uint256 amount);

    modifier whenNotPaused() {
        require(!paused, "Premium subscription paused");
        _;
    }

    modifier onlyOperator() {
        require(msg.sender == operator, "Not operator");
        _;
    }

    /// @dev Hand-rolled because OZ contracts-upgradeable 5.6.1 ships no ReentrancyGuardUpgradeable.
    /// A fresh proxy has _status == 0, which is also treated as not entered.
    modifier nonReentrant() {
        require(_status != _ENTERED, "Reentrant call");
        _status = _ENTERED;
        _;
        _status = _NOT_ENTERED;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address _owner, address _operator, address payable _splitDestination) external initializer {
        require(_operator != address(0), "Zero operator");
        require(_splitDestination != address(0), "Zero split destination");

        __Ownable_init(_owner);
        _status = _NOT_ENTERED;

        operator = _operator;
        splitDestination = _splitDestination;
        erevosDiscountEnabled = true;
        activatedDomainDiscountEnabled = true;
        devShareBps = INITIAL_DEV_SHARE_BPS;

        payTokens[NATIVE] = PayToken(true, 5_000 ether, 40_000 ether, 15_000 ether);
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}

    // ========================================================
    // Membership
    // ========================================================

    function subscribe(address payToken, uint256 numMonths) external payable whenNotPaused nonReentrant {
        require(numMonths >= 1, "numMonths must be >= 1");
        PayToken storage pt = payTokens[payToken];
        require(pt.enabled && pt.membershipPricePerMonth > 0, "Pay token not enabled");

        uint256 required = _applyCoreDiscount(payToken, pt.membershipPricePerMonth * numMonths);

        uint256 base = membershipExpiry[msg.sender] > block.timestamp ? membershipExpiry[msg.sender] : block.timestamp;
        uint256 newExpiry = base + (numMonths * SECONDS_PER_MONTH);
        membershipExpiry[msg.sender] = newExpiry;

        _collect(payToken, required);

        emit MembershipPurchased(msg.sender, payToken, numMonths, required, newExpiry);
    }

    function subscribeAnnual(address payToken, uint256 numYears) external payable whenNotPaused nonReentrant {
        require(numYears >= 1, "numYears must be >= 1");
        PayToken storage pt = payTokens[payToken];
        require(pt.enabled && pt.annualMembershipPricePerYear > 0, "Pay token not enabled");

        uint256 required = _applyCoreDiscount(payToken, pt.annualMembershipPricePerYear * numYears);

        uint256 base = annualMembershipExpiry[msg.sender] > block.timestamp
            ? annualMembershipExpiry[msg.sender]
            : block.timestamp;
        uint256 newExpiry = base + (numYears * SECONDS_PER_YEAR);
        annualMembershipExpiry[msg.sender] = newExpiry;

        _collect(payToken, required);

        emit AnnualMembershipPurchased(msg.sender, payToken, numYears, required, newExpiry);
    }

    function isMembershipActive(address who) public view returns (bool) {
        return membershipExpiry[who] > block.timestamp;
    }

    function isAnnualMember(address who) public view returns (bool) {
        return annualMembershipExpiry[who] > block.timestamp;
    }

    function isEligibleForDiscount(address who) public view returns (bool) {
        if (isAnnualMember(who)) return true;
        if (whitelisted[who]) return true;
        if (erevosDiscountEnabled && erevosShares != address(0) && IERC721(erevosShares).balanceOf(who) > 0) return true;
        return false;
    }

    function isActivatedDomainOwner(address who, bytes32 node) public view returns (bool) {
        if (!activatedDomainDiscountEnabled) return false;
        if (marketplace == address(0) || nameWrapper == address(0) || node == bytes32(0)) return false;
        if (!IMarketplaceLite(marketplace).domainActivated(node)) return false;
        return INameWrapperLite(nameWrapper).ownerOf(uint256(node)) == who;
    }

    // ========================================================
    // PnL statement periods
    // ========================================================

    /// @notice Per-period price. Rounding: the V1 discount step floors first (base/2 or base*2/3),
    /// then the CORE discount floors on that result.
    function _periodPrice(address payToken, bool discounted, uint256 index) internal view returns (uint256) {
        uint256 base = payTokens[payToken].pnlPricePerPeriod;
        uint256 price;
        if (discounted) {
            price = base / 2;
        } else {
            price = index == 0 ? base : (base * 2) / 3;
        }
        return _applyCoreDiscount(payToken, price);
    }

    function _applyCoreDiscount(address payToken, uint256 amount) internal view returns (uint256) {
        if (payToken == NATIVE || payToken != coreToken) return amount;
        return (amount * (BPS - coreDiscountBps)) / BPS;
    }

    function quotePnlPeriods(
        address payToken,
        address buyer,
        uint256 numPeriods,
        bytes32 activatedDomainNode
    ) public view returns (uint256 total) {
        require(numPeriods >= 1 && numPeriods <= MAX_PERIODS_PER_PURCHASE, "Bad period count");
        PayToken storage pt = payTokens[payToken];
        require(pt.enabled && pt.pnlPricePerPeriod > 0, "Pay token not enabled");

        bool discounted = isEligibleForDiscount(buyer) || isActivatedDomainOwner(buyer, activatedDomainNode);
        for (uint256 i = 0; i < numPeriods; i++) {
            total += _periodPrice(payToken, discounted, i);
        }
    }

    function purchasePnlPeriods(
        address payToken,
        address trackedWallet,
        PeriodClaim[] calldata periods,
        bytes32 activatedDomainNode
    ) external payable whenNotPaused nonReentrant {
        require(trackedWallet != address(0), "Zero tracked wallet");
        require(periods.length >= 1, "Must purchase at least one period");
        require(periods.length <= MAX_PERIODS_PER_PURCHASE, "Too many periods in one purchase");
        PayToken storage pt = payTokens[payToken];
        require(pt.enabled && pt.pnlPricePerPeriod > 0, "Pay token not enabled");

        bool discounted = isEligibleForDiscount(msg.sender) || isActivatedDomainOwner(msg.sender, activatedDomainNode);

        uint256 total;
        for (uint256 i = 0; i < periods.length; i++) {
            require(periods[i].periodEnd <= block.timestamp, "Period has not ended yet");

            uint256 price = _periodPrice(payToken, discounted, i);
            total += price;

            emit PnlPeriodPurchased(
                msg.sender,
                trackedWallet,
                payToken,
                periods[i].periodType,
                periods[i].year,
                periods[i].periodEnd,
                price
            );
        }

        _collect(payToken, total);
    }

    // ========================================================
    // Payment collection
    // ========================================================

    /// @dev Native: excess msg.value is refunded. ERC20: msg.value must be 0 and the balance delta
    /// must cover `total`, so fee-on-transfer tokens revert. Credits `total` to escrowed[payToken].
    function _collect(address payToken, uint256 total) internal {
        if (payToken == NATIVE) {
            require(msg.value >= total, "Insufficient payment");
            uint256 refund = msg.value - total;
            if (refund > 0) {
                (bool ok, ) = payable(msg.sender).call{value: refund}("");
                require(ok, "Refund failed");
            }
        } else {
            require(msg.value == 0, "ERC20 payment takes no ETN");
            IERC20 token = IERC20(payToken);
            uint256 before = token.balanceOf(address(this));
            token.safeTransferFrom(msg.sender, address(this), total);
            require(token.balanceOf(address(this)) - before >= total, "Short ERC20 transfer");
        }
        escrowed[payToken] += total;
    }

    // ========================================================
    // Burn registry, routing, split, refund (Phase 3)
    // ========================================================

    /// @notice Replaces the whole burn set atomically. bps must sum to BPS, and CORE must be registered as BURN_FUNCTION.
    function setBurnTokens(
        address[] calldata tokens,
        uint16[] calldata bps,
        BurnMethod[] calldata methods
    ) external onlyOwner {
        uint256 n = tokens.length;
        require(n >= 1 && n <= MAX_BURN_TOKENS, "Bad burn token count");
        require(bps.length == n && methods.length == n, "Length mismatch");

        for (uint256 i = 0; i < burnTokenList.length; i++) {
            address old = burnTokenList[i];
            require(pendingBurnByBurnToken[old] == 0, "Pending slices for removed token");
            delete burnTokens[old];
        }
        delete burnTokenList;

        uint256 sum;
        bool coreRegistered;
        for (uint256 i = 0; i < n; i++) {
            address t = tokens[i];
            require(t != address(0), "Zero burn token");
            require(bps[i] > 0, "Zero bps");
            require(burnTokens[t].bps == 0, "Duplicate burn token");
            burnTokens[t] = BurnToken(bps[i], methods[i]);
            burnTokenList.push(t);
            sum += bps[i];
            if (t == coreToken) {
                require(methods[i] == BurnMethod.BURN_FUNCTION, "CORE must use BURN_FUNCTION");
                coreRegistered = true;
            }
        }
        require(sum == BPS, "Bps must sum to 10000");
        require(coreRegistered, "CORE must be a burn token");

        emit BurnTokensUpdated(tokens, bps, methods);
    }

    /// @notice Route used to swap payToken (or WETH for NATIVE) into burnToken. path[0] and the last element are checked.
    function setSwapPath(address payToken, address burnToken, address[] calldata path) external onlyOwner {
        require(swapRouter != address(0), "Router not set");
        require(payToken != burnToken, "Pay token equals burn token");
        require(path.length >= 2 && path.length <= MAX_SWAP_PATH, "Bad path length");
        address start = payToken == NATIVE ? IUniswapV2Router02Lite(swapRouter).WETH() : payToken;
        require(path[0] == start, "Bad path start");
        require(path[path.length - 1] == burnToken, "Bad path end");
        _swapPaths[payToken][burnToken] = path;
        delete v3HopFee[payToken][burnToken];
        emit SwapPathUpdated(payToken, burnToken, path);
    }

    /// @notice Route with a V3 final hop: an optional V2 prefix (fee-on-transfer safe, e.g. [CORE, WETN])
    /// then one V3 exactInputSingle into burnToken. An empty v2Path makes the V3 hop start from the pay
    /// token (WETH9 for NATIVE). Calling setSwapPath afterwards turns the route back into V2-only.
    function setV3Route(address payToken, address burnToken, address[] calldata v2Path, uint24 fee) external onlyOwner {
        require(v3Router != address(0), "V3 router not set");
        require(payToken != burnToken, "Pay token equals burn token");
        require(fee > 0, "Zero fee");
        if (v2Path.length > 0) {
            require(swapRouter != address(0), "Router not set");
            require(v2Path.length >= 2 && v2Path.length <= MAX_SWAP_PATH, "Bad path length");
            address start = payToken == NATIVE ? IUniswapV2Router02Lite(swapRouter).WETH() : payToken;
            require(v2Path[0] == start, "Bad path start");
            require(v2Path[v2Path.length - 1] != burnToken, "V2 prefix ends at burn token");
            require(v2Path[v2Path.length - 1] != v2Path[0], "V2 prefix loops");
        }
        _swapPaths[payToken][burnToken] = v2Path;
        v3HopFee[payToken][burnToken] = fee;
        emit V3RouteUpdated(payToken, burnToken, v2Path, fee);
    }

    function getSwapPath(address payToken, address burnToken) external view returns (address[] memory) {
        return _swapPaths[payToken][burnToken];
    }

    /// @notice Full route for off-chain quoting. v3Fee == 0 means V2-only (v2Path ends at burnToken);
    /// otherwise v3TokenIn is the token the V3 hop sells into burnToken.
    function getSwapRoute(address payToken, address burnToken)
        external
        view
        returns (address[] memory v2Path, uint24 v3Fee, address v3TokenIn)
    {
        v2Path = _swapPaths[payToken][burnToken];
        v3Fee = v3HopFee[payToken][burnToken];
        if (v3Fee != 0) v3TokenIn = _v3TokenIn(payToken, v2Path);
    }

    function setSwapRouter(address _swapRouter) external onlyOwner {
        swapRouter = _swapRouter;
        emit SwapRouterUpdated(_swapRouter);
    }

    function setV3Router(address _v3Router) external onlyOwner {
        v3Router = _v3Router;
        emit V3RouterUpdated(_v3Router);
    }

    function setDevShareBps(uint16 _devShareBps) external onlyOwner {
        require(_devShareBps <= MAX_DEV_SHARE_BPS, "Dev share above cap");
        devShareBps = _devShareBps;
        emit DevShareBpsUpdated(_devShareBps);
    }

    /// @notice Releases `amount` of escrowed payToken: devShareBps goes to splitDestination, the rest is
    /// split across the burn registry by bps (last token takes the remainder, so no dust is left).
    /// minOuts is indexed like burnTokenList. Failed swaps are recorded in pendingBurn, not reverted.
    function executeSplitForPeriod(
        address payToken,
        uint256 amount,
        uint256[] calldata minOuts,
        uint256 deadline
    ) external onlyOperator whenNotPaused nonReentrant {
        require(amount > 0, "Nothing to split");
        require(escrowed[payToken] >= amount, "Exceeds escrow");
        uint256 n = burnTokenList.length;
        require(n > 0, "No burn tokens");
        require(minOuts.length == n, "minOuts length mismatch");

        escrowed[payToken] -= amount;

        uint256 devAmount = (amount * devShareBps) / BPS;
        uint256 pool = amount - devAmount;

        if (devAmount > 0) _payOut(payToken, splitDestination, devAmount);

        uint256 remaining = pool;
        for (uint256 i = 0; i < n; i++) {
            address burnToken = burnTokenList[i];
            uint256 slice = i == n - 1 ? remaining : (pool * burnTokens[burnToken].bps) / BPS;
            remaining -= slice;
            _executeSlice(payToken, burnToken, slice, minOuts[i], deadline);
        }

        emit PnlPeriodSplitExecuted(msg.sender, payToken, amount, devAmount, splitDestination);
    }

    /// @notice Retries a slice that failed in executeSplitForPeriod. Reverts if the swap fails again.
    function retryPendingBurn(
        address payToken,
        address burnToken,
        uint256 amount,
        uint256 minOut,
        uint256 deadline
    ) external onlyOperator whenNotPaused nonReentrant {
        require(burnTokens[burnToken].bps > 0, "Not a burn token");
        require(amount > 0 && amount <= pendingBurn[payToken][burnToken], "Bad retry amount");
        require(minOut > 0, "minOut required");

        pendingBurn[payToken][burnToken] -= amount;
        pendingBurnByPayToken[payToken] -= amount;
        pendingBurnByBurnToken[burnToken] -= amount;

        (bool ok, uint256 received) = _trySwap(payToken, burnToken, amount, minOut, deadline);
        require(ok, "Retry swap failed");
        _burnHeld(burnToken, received);
        totalBurned[burnToken] += received;
        emit BurnExecuted(burnToken, payToken, amount, received, burnTokens[burnToken].method);
    }

    /// @notice Refunds `amount` of escrowed payToken to `to`.
    function refundPnlPeriod(
        address payToken,
        address payable to,
        uint256 amount
    ) external onlyOperator whenNotPaused nonReentrant {
        require(to != address(0), "Zero refund destination");
        require(amount > 0, "Nothing to refund");
        require(escrowed[payToken] >= amount, "Exceeds escrow");

        escrowed[payToken] -= amount;
        _payOut(payToken, to, amount);

        emit PnlPeriodRefunded(msg.sender, payToken, to, amount);
    }

    /// @notice Owner rescue for tokens sent in by mistake. Cannot touch escrowed or pending-burn balances.
    function rescueToken(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        require(to != address(0), "Zero rescue destination");
        uint256 balance = token == NATIVE ? address(this).balance : IERC20(token).balanceOf(address(this));
        require(balance >= escrowed[token] + pendingBurnByPayToken[token] + amount, "Would touch escrow");
        _payOut(token, to, amount);
        emit TokensRescued(token, to, amount);
    }

    function _executeSlice(address payToken, address burnToken, uint256 slice, uint256 minOut, uint256 deadline)
        internal
    {
        if (slice == 0) return;

        if (payToken == burnToken) {
            _burnHeld(burnToken, slice);
            totalBurned[burnToken] += slice;
            emit BurnExecuted(burnToken, payToken, slice, slice, burnTokens[burnToken].method);
            return;
        }

        require(minOut > 0, "minOut required");
        (bool ok, uint256 received) = _trySwap(payToken, burnToken, slice, minOut, deadline);
        if (!ok) {
            pendingBurn[payToken][burnToken] += slice;
            pendingBurnByPayToken[payToken] += slice;
            pendingBurnByBurnToken[burnToken] += slice;
            emit BurnSliceFailed(payToken, burnToken, slice);
            return;
        }

        _burnHeld(burnToken, received);
        totalBurned[burnToken] += received;
        emit BurnExecuted(burnToken, payToken, slice, received, burnTokens[burnToken].method);
    }

    /// @dev Returns ok=false instead of reverting when no route is configured or the router call fails.
    /// The router allowance is reset to 0 on every path.
    function _trySwap(address payToken, address burnToken, uint256 amountIn, uint256 minOut, uint256 deadline)
        internal
        returns (bool ok, uint256 received)
    {
        IERC20 out = IERC20(burnToken);
        uint256 before = out.balanceOf(address(this));

        if (v3HopFee[payToken][burnToken] != 0) {
            if (v3Router == address(0)) return (false, 0);
            // Both legs run in one self-call, so a failed V3 hop also undoes the V2 prefix and no
            // intermediate (hop) token is ever left behind in this contract.
            try this.executeV3Route{value: payToken == NATIVE ? amountIn : 0}(
                payToken,
                burnToken,
                amountIn,
                minOut,
                deadline
            ) {
                return (true, out.balanceOf(address(this)) - before);
            } catch {
                return (false, 0);
            }
        }

        address[] memory path = _swapPaths[payToken][burnToken];
        if (path.length < 2 || swapRouter == address(0)) return (false, 0);

        IUniswapV2Router02Lite router = IUniswapV2Router02Lite(swapRouter);
        bool success;

        if (payToken == NATIVE) {
            try router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: amountIn}(
                minOut,
                path,
                address(this),
                deadline
            ) {
                success = true;
            } catch {}
        } else {
            IERC20 pay = IERC20(payToken);
            pay.forceApprove(swapRouter, amountIn);
            try router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
                amountIn,
                minOut,
                path,
                address(this),
                deadline
            ) {
                success = true;
            } catch {}
            pay.forceApprove(swapRouter, 0);
        }

        if (!success) return (false, 0);
        return (true, out.balanceOf(address(this)) - before);
    }

    /// @notice Internal step of _trySwap, external only so it can run as an all-or-nothing self-call.
    /// The V2 prefix takes no per-hop minimum: minOut on the final V3 hop bounds the whole route.
    function executeV3Route(address payToken, address burnToken, uint256 amountIn, uint256 minOut, uint256 deadline)
        external
        payable
    {
        require(msg.sender == address(this), "Only self");
        require(block.timestamp <= deadline, "Expired");

        address[] memory path = _swapPaths[payToken][burnToken];
        address tokenIn = _v3TokenIn(payToken, path);
        uint256 hopIn = amountIn;
        uint256 value;

        if (path.length >= 2) {
            IERC20 hop = IERC20(tokenIn);
            uint256 hopBefore = hop.balanceOf(address(this));
            IUniswapV2Router02Lite router = IUniswapV2Router02Lite(swapRouter);
            if (payToken == NATIVE) {
                router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: amountIn}(0, path, address(this), deadline);
            } else {
                IERC20(payToken).forceApprove(swapRouter, amountIn);
                router.swapExactTokensForTokensSupportingFeeOnTransferTokens(amountIn, 0, path, address(this), deadline);
                IERC20(payToken).forceApprove(swapRouter, 0);
            }
            hopIn = hop.balanceOf(address(this)) - hopBefore;
        } else if (payToken == NATIVE) {
            value = amountIn; // SwapRouter02 wraps msg.value into WETH9
        }

        if (value == 0) IERC20(tokenIn).forceApprove(v3Router, hopIn);
        IV3SwapRouterLite(v3Router).exactInputSingle{value: value}(
            IV3SwapRouterLite.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: burnToken,
                fee: v3HopFee[payToken][burnToken],
                recipient: address(this),
                amountIn: hopIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            })
        );
        if (value == 0) IERC20(tokenIn).forceApprove(v3Router, 0);
    }

    function _v3TokenIn(address payToken, address[] memory v2Path) internal view returns (address) {
        if (v2Path.length >= 2) return v2Path[v2Path.length - 1];
        if (payToken != NATIVE) return payToken;
        return v3Router == address(0) ? address(0) : IV3SwapRouterLite(v3Router).WETH9();
    }

    function _burnHeld(address token, uint256 amount) internal {
        if (burnTokens[token].method == BurnMethod.BURN_FUNCTION) {
            IBurnableERC20(token).burn(amount);
        } else {
            IERC20(token).safeTransfer(DEAD, amount);
        }
    }

    function _payOut(address token, address to, uint256 amount) internal {
        if (token == NATIVE) {
            (bool ok, ) = payable(to).call{value: amount}("");
            require(ok, "Transfer failed");
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    // ========================================================
    // Admin
    // ========================================================

    function setPayToken(
        address token,
        bool enabled,
        uint256 membershipPricePerMonth,
        uint256 annualMembershipPricePerYear,
        uint256 pnlPricePerPeriod
    ) external onlyOwner {
        require(token != address(this), "Cannot be this contract");
        payTokens[token] = PayToken(enabled, membershipPricePerMonth, annualMembershipPricePerYear, pnlPricePerPeriod);
        emit PayTokenUpdated(token, enabled, membershipPricePerMonth, annualMembershipPricePerYear, pnlPricePerPeriod);
    }

    /// @notice Enables or disables a pay token without touching its prices.
    function setPayTokenEnabled(address token, bool enabled) external onlyOwner {
        payTokens[token].enabled = enabled;
        emit PayTokenEnabledUpdated(token, enabled);
    }

    function setCoreToken(address _coreToken) external onlyOwner {
        coreToken = _coreToken;
        emit CoreTokenUpdated(_coreToken);
    }

    /// @notice Capped only at 100% (BPS), which would make CORE payments free. No further owner cap, per the confirmed plan.
    function setCoreDiscountBps(uint16 _coreDiscountBps) external onlyOwner {
        require(_coreDiscountBps <= BPS, "Discount above 100%");
        coreDiscountBps = _coreDiscountBps;
        emit CoreDiscountBpsUpdated(_coreDiscountBps);
    }

    function setOperator(address _operator) external onlyOwner {
        require(_operator != address(0), "Zero operator");
        operator = _operator;
        emit OperatorUpdated(_operator);
    }

    function setSplitDestination(address payable _splitDestination) external onlyOwner {
        require(_splitDestination != address(0), "Zero split destination");
        splitDestination = _splitDestination;
        emit SplitDestinationUpdated(_splitDestination);
    }

    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
        emit PausedUpdated(_paused);
    }

    function setWhitelisted(address who, bool value) external onlyOwner {
        whitelisted[who] = value;
        emit WhitelistUpdated(who, value);
    }

    function setWhitelistedBatch(address[] calldata whos, bool value) external onlyOwner {
        for (uint256 i = 0; i < whos.length; i++) {
            whitelisted[whos[i]] = value;
            emit WhitelistUpdated(whos[i], value);
        }
    }

    function setErevosShares(address _erevosShares) external onlyOwner {
        erevosShares = _erevosShares;
        emit ErevosSharesUpdated(_erevosShares);
    }

    function setErevosDiscountEnabled(bool enabled) external onlyOwner {
        erevosDiscountEnabled = enabled;
        emit ErevosDiscountEnabledUpdated(enabled);
    }

    function setMarketplace(address _marketplace) external onlyOwner {
        marketplace = _marketplace;
        emit MarketplaceUpdated(_marketplace);
    }

    function setNameWrapper(address _nameWrapper) external onlyOwner {
        nameWrapper = _nameWrapper;
        emit NameWrapperUpdated(_nameWrapper);
    }

    function setActivatedDomainDiscountEnabled(bool enabled) external onlyOwner {
        activatedDomainDiscountEnabled = enabled;
        emit ActivatedDomainDiscountEnabledUpdated(enabled);
    }
}
