const { expect } = require("chai");
const { ethers } = require("hardhat");

const E = (n) => ethers.parseEther(String(n));
const V3 = 0;
const V2 = 1;

async function fund(pool, token, amount) {
  await token.mint(pool, amount);
}

async function deployFixture() {
  const [owner, executor, recipient, stranger] = await ethers.getSigners();
  const wetn = await (await ethers.getContractFactory("ArbMockWETN")).deploy();
  // Back every minted WETN with native coin, so withdraw() can always pay out.
  await ethers.provider.send("hardhat_setBalance", [await wetn.getAddress(), ethers.toBeHex(E("100000000"))]);
  const Token = await ethers.getContractFactory("MockArbToken");
  const bolt = await Token.deploy("BOLT");
  const dyno = await Token.deploy("DYNO");

  const W = await wetn.getAddress();
  const B = await bolt.getAddress();
  const D = await dyno.getAddress();

  // BOLT is cheap on the V3 pool (2 WETN) and dear on the V2 pair (~2.22 WETN): WETN -> BOLT (V3) -> WETN (V2) pays.
  const v3 = await (await ethers.getContractFactory("ArbMockV3Pool")).deploy(W, B);
  await fund(v3, wetn, E(1000000));
  await fund(v3, bolt, E(500000));
  await v3.sync();
  const v2 = await (await ethers.getContractFactory("ArbMockV2Pair")).deploy(W, B);
  await fund(v2, wetn, E(1000000));
  await fund(v2, bolt, E(450000));
  await v2.sync();

  // A triangle leg: BOLT/DYNO (V3) and DYNO/WETN (V2).
  const bd = await (await ethers.getContractFactory("ArbMockV3Pool")).deploy(B, D);
  await fund(bd, bolt, E(500000));
  await fund(bd, dyno, E(1000));
  await bd.sync();
  const dw = await (await ethers.getContractFactory("ArbMockV2Pair")).deploy(D, W);
  await fund(dw, dyno, E(1000));
  await fund(dw, wetn, E(1100000)); // DYNO 10% dear here: the triangle has a gap
  await dw.sync();

  const arb = await (await ethers.getContractFactory("ZephyrosFlashArb")).deploy(W, owner.address, executor.address, recipient.address);

  const hop = (pool, tokenIn, tokenOut, kind) => ({ pool, tokenIn, tokenOut, kind, v2FeeBps: kind === V2 ? 30 : 0 });
  const v3First = [hop(await v3.getAddress(), W, B, V3), hop(await v2.getAddress(), B, W, V2)];
  const v2First = [hop(await v2.getAddress(), W, B, V2), hop(await v3.getAddress(), B, W, V3)];
  const triangle = [hop(await v3.getAddress(), W, B, V3), hop(await bd.getAddress(), B, D, V3), hop(await dw.getAddress(), D, W, V2)];

  return { arb, wetn, bolt, dyno, v3, v2, bd, dw, owner, executor, recipient, stranger, W, B, D, hop, v3First, v2First, triangle };
}

async function quoteOf(arb, hops, amount) {
  const [profits, gas] = await arb.quoteBatch.staticCall([hops], [[amount]]);
  return { profit: profits[0][0], gas: gas[0][0] };
}

describe("ZephyrosFlashArb", function () {
  describe("execution", function () {
    it("runs a V3-first loop with no capital and pays the profit to the recipient as native ETN", async function () {
      const { arb, wetn, executor, recipient, v3First } = await deployFixture();
      const { profit: quoted } = await quoteOf(arb, v3First, E(10000));
      expect(quoted).to.be.gt(0n);
      expect(await wetn.balanceOf(arb)).to.equal(0n); // holds nothing going in

      const before = await ethers.provider.getBalance(recipient.address);
      await expect(arb.connect(executor).execute(v3First, E(10000), 0, 1n << 60n, ethers.ZeroHash)).to.emit(arb, "Arb");
      const gained = (await ethers.provider.getBalance(recipient.address)) - before;
      expect(gained).to.equal(quoted); // the quote is exactly what execution delivers
      expect(await wetn.balanceOf(arb)).to.equal(0n);
      expect(await ethers.provider.getBalance(arb)).to.equal(0n);
    });

    it("runs a V2-first loop (V2 flash swap) when the prices are the other way round", async function () {
      const { arb, wetn, bolt, v3, v2, executor, recipient, v2First } = await deployFixture();
      // Flip it: BOLT cheap on V2, dear on V3.
      await bolt.mint(v2, E(100000));
      await v2.sync();
      await wetn.mint(v3, E(200000));
      await v3.sync();
      const { profit } = await quoteOf(arb, v2First, E(10000));
      expect(profit).to.be.gt(0n);
      const before = await ethers.provider.getBalance(recipient.address);
      await arb.connect(executor).execute(v2First, E(10000), profit, 1n << 60n, ethers.ZeroHash);
      expect((await ethers.provider.getBalance(recipient.address)) - before).to.equal(profit);
    });

    it("runs a 3-hop triangle mixing V3 and V2", async function () {
      const { arb, executor, recipient, triangle } = await deployFixture();
      const { profit } = await quoteOf(arb, triangle, E(5000));
      expect(profit).to.be.gt(0n);
      const before = await ethers.provider.getBalance(recipient.address);
      await arb.connect(executor).execute(triangle, E(5000), 0, 1n << 60n, ethers.ZeroHash);
      expect((await ethers.provider.getBalance(recipient.address)) - before).to.equal(profit);
    });

    it("reverts a losing loop (Unprofitable) and leaves every pool untouched", async function () {
      const { arb, v3, v2, executor, v2First } = await deployFixture();
      const s3 = await v3.reserve0();
      const [r0] = await v2.getReserves();
      await expect(arb.connect(executor).execute(v2First, E(10000), 0, 1n << 60n, ethers.ZeroHash)).to.be.reverted;
      expect(await v3.reserve0()).to.equal(s3);
      expect((await v2.getReserves())[0]).to.equal(r0);
    });

    it("reverts below minProfit (TooLittle)", async function () {
      const { arb, executor, v3First } = await deployFixture();
      const { profit } = await quoteOf(arb, v3First, E(10000));
      await expect(arb.connect(executor).execute(v3First, E(10000), profit + 1n, 1n << 60n, ethers.ZeroHash))
        .to.be.revertedWithCustomError(arb, "TooLittle")
        .withArgs(profit, profit + 1n);
    });

    it("reverts after maxBlock (Late)", async function () {
      const { arb, executor, v3First } = await deployFixture();
      const bn = BigInt(await ethers.provider.getBlockNumber());
      await expect(arb.connect(executor).execute(v3First, E(1000), 0, bn, ethers.ZeroHash)).to.be.revertedWithCustomError(arb, "Late");
    });

    it("checks the route's pool states when given a stateHash (Stale once a pool moves)", async function () {
      const { arb, wetn, v2, executor, v3First } = await deployFixture();
      const hash = await arb.stateHashOf(v3First);
      // The JS side builds the same hash from poolStates(): keccak of (pool, stateWord) per hop.
      const [, states] = await arb.poolStates(v3First.map((h) => h.pool), v3First.map((h) => h.kind));
      const local = ethers.solidityPackedKeccak256(v3First.flatMap(() => ["address", "uint256"]), v3First.flatMap((h, i) => [h.pool, states[i]]));
      expect(local).to.equal(hash);

      await wetn.mint(v2, E(1)); // someone else trades the pair
      await v2.sync();
      await expect(arb.connect(executor).execute(v3First, E(1000), 0, 1n << 60n, hash)).to.be.revertedWithCustomError(arb, "Stale");
      await arb.connect(executor).execute(v3First, E(1000), 0, 1n << 60n, await arb.stateHashOf(v3First));
    });

    it("the best size from a batch of quotes beats both smaller and larger sizes", async function () {
      const { arb, v3First } = await deployFixture();
      const sizes = [1000, 5000, 10000, 20000, 30000, 50000, 80000].map(E);
      const [profits] = await arb.quoteBatch.staticCall([v3First], [sizes]);
      const p = profits[0];
      const best = p.reduce((bi, x, i) => (x > p[bi] ? i : bi), 0);
      expect(best).to.be.gt(0);
      expect(best).to.be.lt(sizes.length - 1);
      expect(p[sizes.length - 1]).to.be.lt(p[best]);
    });
  });

  describe("quotes", function () {
    it("quote() always reverts with QuoteResult and changes nothing", async function () {
      const { arb, v3, stranger, v3First } = await deployFixture();
      const r0 = await v3.reserve0();
      await expect(arb.connect(stranger).quote(v3First, E(1000))).to.be.revertedWithCustomError(arb, "QuoteResult");
      expect(await v3.reserve0()).to.equal(r0);
    });

    it("quoteBatch reads a losing loop as 0 and keeps the others", async function () {
      const { arb, v3First, v2First } = await deployFixture();
      const [profits, gas] = await arb.quoteBatch.staticCall([v3First, v2First], [[E(1000), E(2000)], [E(1000)]]);
      expect(profits[0][0]).to.be.gt(0n);
      expect(profits[0][1]).to.be.gt(profits[0][0]);
      expect(gas[0][0]).to.be.gt(50000n);
      expect(profits[1][0]).to.equal(0n);
      expect(gas[1][0]).to.equal(0n);
    });
  });

  describe("routes", function () {
    it("rejects a route that doesn't start and end in WETN, doesn't chain, repeats a pool or is too short", async function () {
      const { arb, executor, hop, v3, v2, bd, W, B, D, v3First } = await deployFixture();
      const ex = (hops) => arb.connect(executor).execute(hops, E(1), 0, 1n << 60n, ethers.ZeroHash);
      const a3 = await v3.getAddress();
      const a2 = await v2.getAddress();
      await expect(ex([hop(a3, B, W, V3), hop(a2, W, B, V2)])).to.be.revertedWithCustomError(arb, "BadRoute");
      await expect(ex([hop(a3, W, B, V3), hop(await bd.getAddress(), D, W, V3)])).to.be.revertedWithCustomError(arb, "BadRoute");
      await expect(ex([hop(a3, W, B, V3), hop(a3, B, W, V3)])).to.be.revertedWithCustomError(arb, "BadRoute");
      await expect(ex([v3First[0]])).to.be.revertedWithCustomError(arb, "BadRoute");
      await expect(ex([v3First[0], { ...v3First[1], kind: 2 }])).to.be.revertedWithCustomError(arb, "BadRoute");
      await expect(arb.connect(executor).execute(v3First, 0, 0, 1n << 60n, ethers.ZeroHash)).to.be.revertedWithCustomError(arb, "BadRoute");
    });
  });

  describe("access and safety", function () {
    it("only the executor or owner can execute", async function () {
      const { arb, owner, stranger, v3First } = await deployFixture();
      await expect(arb.connect(stranger).execute(v3First, E(1000), 0, 1n << 60n, ethers.ZeroHash)).to.be.revertedWithCustomError(arb, "NotExecutor");
      await arb.connect(owner).execute(v3First, E(1000), 0, 1n << 60n, ethers.ZeroHash);
    });

    it("callbacks from anyone but the awaited pool are refused", async function () {
      const { arb, wetn, stranger, v3First } = await deployFixture();
      await wetn.mint(arb, E(50)); // something worth stealing
      const data = ethers.AbiCoder.defaultAbiCoder().encode(["tuple(address,address,address,uint8,uint16)[]", "uint256"], [v3First.map((h) => [h.pool, h.tokenIn, h.tokenOut, h.kind, h.v2FeeBps]), E(1)]);
      await expect(arb.connect(stranger).electroSwapV3SwapCallback(E(50), -1n, data)).to.be.revertedWithCustomError(arb, "BadCallback");
      await expect(arb.connect(stranger).uniswapV2Call(await arb.getAddress(), 1, 0, data)).to.be.revertedWithCustomError(arb, "BadCallback");
      expect(await wetn.balanceOf(arb)).to.equal(E(50));
    });

    it("a fake pool in a quote can't keep anything (quotes always revert)", async function () {
      const { arb, wetn, stranger, hop, W, B, v2 } = await deployFixture();
      await wetn.mint(arb, E(50));
      const evil = await (await ethers.getContractFactory("ArbMaliciousPool")).deploy();
      const route = [hop(await evil.getAddress(), W, B, V3), hop(await v2.getAddress(), B, W, V2)];
      await arb.connect(stranger).quoteBatch([route], [[E(50)]]); // sent as a real transaction
      expect(await wetn.balanceOf(arb)).to.equal(E(50));
    });

    it("owner admin: executor, recipient, two-step ownership, rescue", async function () {
      const { arb, wetn, owner, stranger, recipient } = await deployFixture();
      await expect(arb.connect(stranger).setExecutor(stranger.address)).to.be.revertedWithCustomError(arb, "NotOwner");
      await expect(arb.connect(stranger).rescue(ethers.ZeroAddress, stranger.address, 1)).to.be.revertedWithCustomError(arb, "NotOwner");
      await arb.setExecutor(stranger.address);
      expect(await arb.executor()).to.equal(stranger.address);
      await expect(arb.setRecipient(ethers.ZeroAddress)).to.be.revertedWithCustomError(arb, "BadRoute");
      await arb.setRecipient(stranger.address);
      expect(await arb.recipient()).to.equal(stranger.address);

      await wetn.mint(arb, E(5));
      await arb.rescue(await wetn.getAddress(), recipient.address, E(5));
      expect(await wetn.balanceOf(recipient.address)).to.equal(E(5));
      await owner.sendTransaction({ to: await arb.getAddress(), value: E(1) });
      await arb.rescue(ethers.ZeroAddress, recipient.address, E(1));
      expect(await ethers.provider.getBalance(arb)).to.equal(0n);

      await arb.transferOwnership(stranger.address);
      expect(await arb.owner()).to.equal(owner.address);
      await expect(arb.connect(recipient).acceptOwnership()).to.be.revertedWithCustomError(arb, "NotOwner");
      await arb.connect(stranger).acceptOwnership();
      expect(await arb.owner()).to.equal(stranger.address);
    });
  });
});
