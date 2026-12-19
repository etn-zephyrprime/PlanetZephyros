// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// ZephyrosFlashArb: atomic, capital-free arbitrage loops on ElectroSwap (V3 pools and V2 pairs).
//
// A route is a list of hops that starts and ends in WETN (e.g. WETN -> BOLT on a V3 pool, BOLT ->
// WETN on the V2 pair). The FIRST hop is a flash swap: the pool sends its output first and is paid
// its WETN input only at the end, out of the loop's own proceeds — so the contract never needs to
// hold capital, and the loop's size is limited only by the pools' liquidity. If the loop does not
// return at least what the first pool is owed, the whole transaction reverts.
//
// Every later hop is a plain swap out of the contract's balance: a V3 hop pays its input in the
// pool's callback; a V2 hop sends its input to the pair first and asks for the output it buys.
//
// Who can do what:
//   - execute(): the executor (the bot's hot wallet) or the owner. Profit is unwrapped and sent to
//     `recipient` as native ETN. Nothing else can move funds out of here except the owner's rescue().
//   - quote() / quoteBatch(): anyone. They run the real loop and then ALWAYS revert, returning the
//     result in the revert data, so nothing they do persists. The bot uses quoteBatch in an
//     eth_call to price many routes and sizes in one round trip.
//   - The swap callbacks only accept the one pool this contract is waiting on, mid-execution.
//
// ElectroSwap renamed Uniswap V3's swap callback to electroSwapV3SwapCallback (read from the
// verified pool source); its V2 pairs still call the standard uniswapV2Call (selector found in
// the pair's bytecode). Its V2 fee is 0.3% (997/1000 — checked against real swaps), but the fee
// is passed per hop so a pair with another fee needs no new contract.
//
// Electroneum has no transient storage (London EVM), so the callback guard lives in storage and
// never goes back to zero (non-zero -> non-zero writes are the cheap ones).

interface IERC20Min {
    function balanceOf(address account) external view returns (uint256);

    function transfer(address to, uint256 amount) external returns (bool);
}

interface IWETN {
    function withdraw(uint256 amount) external;
}

interface IElectroSwapV3Pool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);

    function slot0()
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked);

    function liquidity() external view returns (uint128);
}

interface IElectroSwapV2Pair {
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

contract ZephyrosFlashArb {
    /// One swap in a loop. kind: 0 = V3 pool, 1 = V2 pair. v2FeeBps: the V2 pair's fee (30 = 0.3%); ignored for V3.
    struct Hop {
        address pool;
        address tokenIn;
        address tokenOut;
        uint8 kind;
        uint16 v2FeeBps;
    }

    uint8 internal constant KIND_V3 = 0;
    uint8 internal constant KIND_V2 = 1;
    uint256 internal constant MAX_HOPS = 6;
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    // Callback guard stages.
    uint256 internal constant IDLE = 1;
    uint256 internal constant FLASH = 2; // waiting on the first hop's callback: run the rest of the loop
    uint256 internal constant PAY = 3; // waiting on a later V3 hop's callback: just pay its input
    uint256 internal constant RUNNING = 4; // inside the loop, between swaps

    address public immutable WETN;

    address public owner;
    address public pendingOwner;
    address public executor;
    address public recipient;

    address private _expectedPool = address(1);
    uint256 private _stage = IDLE;
    address private _payToken = address(1);

    event Arb(address indexed firstPool, uint256 hops, uint256 amountIn, uint256 profit);
    event ExecutorSet(address executor);
    event RecipientSet(address recipient);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotExecutor();
    error Busy();
    error BadRoute();
    error BadCallback();
    error Late(uint256 maxBlock, uint256 blockNumber);
    error Stale();
    error Unprofitable(uint256 amountOut, uint256 owed);
    error TooLittle(uint256 profit, uint256 minProfit);
    error TransferFailed();
    /// quote()'s answer, always delivered as a revert: profit in WETN wei and the gas the loop used.
    error QuoteResult(uint256 profit, uint256 gasUsed);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address wetn, address owner_, address executor_, address recipient_) {
        if (wetn == address(0) || owner_ == address(0) || recipient_ == address(0)) revert BadRoute();
        WETN = wetn;
        owner = owner_;
        executor = executor_;
        recipient = recipient_;
        emit OwnershipTransferred(address(0), owner_);
        emit ExecutorSet(executor_);
        emit RecipientSet(recipient_);
    }

    receive() external payable {}

    // ───────────────────────────────────────── execution ─────────────────────────────────────────

    /// Runs the loop and sends the profit to `recipient` as native ETN. Reverts (cheaply, before any
    /// swap) once `maxBlock` has passed, or when `stateHash` is set and any pool on the route has moved
    /// since the bot priced it — someone else got there first, so there is nothing left to take.
    function execute(Hop[] calldata hops, uint256 amountIn, uint256 minProfit, uint256 maxBlock, bytes32 stateHash)
        external
        returns (uint256 profit)
    {
        if (msg.sender != executor && msg.sender != owner) revert NotExecutor();
        if (block.number > maxBlock) revert Late(maxBlock, block.number);
        if (stateHash != bytes32(0) && stateHashOf(hops) != stateHash) revert Stale();
        profit = _run(hops, amountIn);
        if (profit < minProfit) revert TooLittle(profit, minProfit);
        if (profit > 0) {
            IWETN(WETN).withdraw(profit);
            (bool ok, ) = recipient.call{value: profit}("");
            if (!ok) revert TransferFailed();
        }
        emit Arb(hops[0].pool, hops.length, amountIn, profit);
    }

    /// Runs the loop for real, then reverts with QuoteResult(profit, gasUsed). Open to anyone: nothing persists.
    function quote(Hop[] calldata hops, uint256 amountIn) external {
        uint256 g = gasleft();
        uint256 profit = _run(hops, amountIn);
        revert QuoteResult(profit, g - gasleft());
    }

    /// Many quotes in one call (use it as an eth_call). profits[i][j] / gasUsed[i][j] are route i at
    /// amounts[i][j]; a loop that loses or fails reads as profit 0, gas 0.
    function quoteBatch(Hop[][] calldata routes, uint256[][] calldata amounts)
        external
        returns (uint256[][] memory profits, uint256[][] memory gasUsed)
    {
        if (routes.length != amounts.length) revert BadRoute();
        profits = new uint256[][](routes.length);
        gasUsed = new uint256[][](routes.length);
        for (uint256 i = 0; i < routes.length; i++) {
            (profits[i], gasUsed[i]) = _quoteRoute(routes[i], amounts[i]);
        }
    }

    function _quoteRoute(Hop[] calldata hops, uint256[] calldata amounts) internal returns (uint256[] memory profits, uint256[] memory gasUsed) {
        profits = new uint256[](amounts.length);
        gasUsed = new uint256[](amounts.length);
        for (uint256 j = 0; j < amounts.length; j++) {
            (profits[j], gasUsed[j]) = _quoteOne(hops, amounts[j]);
        }
    }

    function _quoteOne(Hop[] calldata hops, uint256 amountIn) internal returns (uint256 profit, uint256 gasUsed) {
        try this.quote(hops, amountIn) {} catch (bytes memory r) {
            if (r.length == 68 && bytes4(r) == QuoteResult.selector) {
                assembly ("memory-safe") {
                    profit := mload(add(r, 36))
                    gasUsed := mload(add(r, 68))
                }
            }
        }
    }

    // ────────────────────────────────────────── views ───────────────────────────────────────────

    /// Each pool's state word, as stateHashOf hashes it: a V3 pool's sqrtPriceX96, or a V2 pair's
    /// reserve0 << 112 | reserve1. Also returns V3 liquidity (0 for V2) and the block they were read at.
    function poolStates(address[] calldata pools, uint8[] calldata kinds)
        external
        view
        returns (uint256 blockNumber, uint256[] memory states, uint256[] memory liquidity)
    {
        if (pools.length != kinds.length) revert BadRoute();
        blockNumber = block.number;
        states = new uint256[](pools.length);
        liquidity = new uint256[](pools.length);
        for (uint256 i = 0; i < pools.length; i++) {
            states[i] = _stateWord(pools[i], kinds[i]);
            if (kinds[i] == KIND_V3) liquidity[i] = IElectroSwapV3Pool(pools[i]).liquidity();
        }
    }

    /// keccak256 of (pool, state word) for every hop, in order — what execute() compares `stateHash` to.
    function stateHashOf(Hop[] calldata hops) public view returns (bytes32) {
        bytes memory packed;
        for (uint256 i = 0; i < hops.length; i++) {
            packed = abi.encodePacked(packed, hops[i].pool, _stateWord(hops[i].pool, hops[i].kind));
        }
        return keccak256(packed);
    }

    // ───────────────────────────────────────── callbacks ─────────────────────────────────────────

    function electroSwapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        if (msg.sender != _expectedPool) revert BadCallback();
        uint256 stage = _stage;
        uint256 owed = uint256(amount0Delta > 0 ? amount0Delta : amount1Delta);
        if (stage == PAY) {
            _transfer(_payToken, msg.sender, owed);
            return;
        }
        if (stage != FLASH) revert BadCallback();
        _stage = RUNNING;
        uint256 received = uint256(-(amount0Delta < 0 ? amount0Delta : amount1Delta));
        (Hop[] memory hops, ) = abi.decode(data, (Hop[], uint256));
        _finishLoop(hops, received, owed, msg.sender);
    }

    function uniswapV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external {
        if (msg.sender != _expectedPool || _stage != FLASH || sender != address(this)) revert BadCallback();
        _stage = RUNNING;
        (Hop[] memory hops, uint256 owed) = abi.decode(data, (Hop[], uint256));
        _finishLoop(hops, amount0 > 0 ? amount0 : amount1, owed, msg.sender);
    }

    // ───────────────────────────────────────── internals ─────────────────────────────────────────

    /// Flash-swaps the first hop; its callback runs the rest (_finishLoop). Returns the WETN gained.
    function _run(Hop[] calldata hops, uint256 amountIn) internal returns (uint256) {
        if (_stage != IDLE) revert Busy();
        _checkRoute(hops);
        if (amountIn == 0) revert BadRoute();
        uint256 before = IERC20Min(WETN).balanceOf(address(this));

        Hop calldata first = hops[0];
        bool zeroForOne = first.tokenIn < first.tokenOut;
        _expectedPool = first.pool;
        _stage = FLASH;
        if (first.kind == KIND_V3) {
            IElectroSwapV3Pool(first.pool).swap(
                address(this),
                zeroForOne,
                int256(amountIn),
                zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1,
                abi.encode(hops, amountIn)
            );
        } else {
            (uint256 rIn, uint256 rOut) = _reserves(first.pool, zeroForOne);
            uint256 out = _v2AmountOut(amountIn, rIn, rOut, first.v2FeeBps);
            if (out == 0) revert Unprofitable(0, amountIn);
            IElectroSwapV2Pair(first.pool).swap(zeroForOne ? 0 : out, zeroForOne ? out : 0, address(this), abi.encode(hops, amountIn));
        }
        // The callback must have run (a pool that skipped it would leave us still in FLASH).
        if (_stage != RUNNING) revert BadCallback();
        _stage = IDLE;
        _expectedPool = address(1);

        uint256 afterBal = IERC20Min(WETN).balanceOf(address(this));
        return afterBal > before ? afterBal - before : 0;
    }

    /// Inside the first hop's callback: swap `received` through hops[1..], then pay the first pool its WETN.
    function _finishLoop(Hop[] memory hops, uint256 received, uint256 owed, address firstPool) internal {
        uint256 amount = received;
        for (uint256 i = 1; i < hops.length; i++) {
            amount = _swap(hops[i], amount);
        }
        if (amount < owed) revert Unprofitable(amount, owed);
        _transfer(WETN, firstPool, owed);
    }

    /// One later hop, paid from this contract's balance. Returns what it actually delivered.
    function _swap(Hop memory hop, uint256 amountIn) internal returns (uint256) {
        bool zeroForOne = hop.tokenIn < hop.tokenOut;
        uint256 balBefore = IERC20Min(hop.tokenOut).balanceOf(address(this));
        if (hop.kind == KIND_V3) {
            _expectedPool = hop.pool;
            _payToken = hop.tokenIn;
            _stage = PAY;
            IElectroSwapV3Pool(hop.pool).swap(address(this), zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, "");
            _stage = RUNNING;
        } else {
            _transfer(hop.tokenIn, hop.pool, amountIn);
            (uint256 rIn, uint256 rOut) = _reserves(hop.pool, zeroForOne);
            // What actually arrived (a token that taxes transfers delivers less than was sent).
            uint256 actualIn = IERC20Min(hop.tokenIn).balanceOf(hop.pool) - rIn;
            uint256 out = _v2AmountOut(actualIn, rIn, rOut, hop.v2FeeBps);
            IElectroSwapV2Pair(hop.pool).swap(zeroForOne ? 0 : out, zeroForOne ? out : 0, address(this), "");
        }
        return IERC20Min(hop.tokenOut).balanceOf(address(this)) - balBefore;
    }

    /// 2..MAX_HOPS hops, WETN in and out, each hop's output is the next one's input, known kinds, no pool twice.
    function _checkRoute(Hop[] calldata hops) internal view {
        uint256 n = hops.length;
        if (n < 2 || n > MAX_HOPS) revert BadRoute();
        if (hops[0].tokenIn != WETN || hops[n - 1].tokenOut != WETN) revert BadRoute();
        for (uint256 i = 0; i < n; i++) {
            Hop calldata h = hops[i];
            if (h.kind > KIND_V2 || h.tokenIn == h.tokenOut || h.pool == address(0)) revert BadRoute();
            if (h.kind == KIND_V2 && h.v2FeeBps >= 10000) revert BadRoute();
            if (i + 1 < n && h.tokenOut != hops[i + 1].tokenIn) revert BadRoute();
            for (uint256 j = 0; j < i; j++) {
                if (hops[j].pool == h.pool) revert BadRoute();
            }
        }
    }

    function _stateWord(address pool, uint8 kind) internal view returns (uint256) {
        if (kind == KIND_V3) {
            (uint160 sqrtPriceX96, , , , , , ) = IElectroSwapV3Pool(pool).slot0();
            return uint256(sqrtPriceX96);
        }
        (uint112 r0, uint112 r1, ) = IElectroSwapV2Pair(pool).getReserves();
        return (uint256(r0) << 112) | uint256(r1);
    }

    function _reserves(address pair, bool zeroForOne) internal view returns (uint256 rIn, uint256 rOut) {
        (uint112 r0, uint112 r1, ) = IElectroSwapV2Pair(pair).getReserves();
        (rIn, rOut) = zeroForOne ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    function _v2AmountOut(uint256 amountIn, uint256 rIn, uint256 rOut, uint16 feeBps) internal pure returns (uint256) {
        uint256 inWithFee = amountIn * (10000 - feeBps);
        return (inWithFee * rOut) / (rIn * 10000 + inWithFee);
    }

    function _transfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Min.transfer.selector, to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    // ─────────────────────────────────────────── admin ───────────────────────────────────────────

    function setExecutor(address executor_) external onlyOwner {
        executor = executor_;
        emit ExecutorSet(executor_);
    }

    function setRecipient(address recipient_) external onlyOwner {
        if (recipient_ == address(0)) revert BadRoute();
        recipient = recipient_;
        emit RecipientSet(recipient_);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /// Moves anything left here (WETN dust, a partly-filled hop's leftover token, stray ETN) out.
    /// token = address(0) for native ETN.
    function rescue(address token, address to, uint256 amount) external onlyOwner {
        if (_stage != IDLE) revert Busy();
        if (token == address(0)) {
            (bool ok, ) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _transfer(token, to, amount);
        }
    }
}
