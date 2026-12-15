const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");

const E = (n) => ethers.parseEther(n);
const NATIVE = ethers.ZeroAddress;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const FEE = 3000;
const ZERO_NODE = ethers.ZeroHash;
const DEV_BPS = 5000;
const BURN_FUNCTION = 0;
const DEAD_ADDRESS = 1;

async function deadline() {
  const block = await ethers.provider.getBlock("latest");
  return block.timestamp + 3600;
}

// Mirrors mainnet: dev 50%, then CORE 50% (burn()) and CLUB 50% (to DEAD) of the remainder.
// CORE -> WETN on the V2 router (rate 2), WETN -> CLUB on the V3 router (rate 3).
async function deployFixture({ hopToken = "MockERC20" } = {}) {
  const [owner, operator, split, alice] = await ethers.getSigners();
  const ArgusV2 = await ethers.getContractFactory("ArgusV2");
  const argus = await upgrades.deployProxy(ArgusV2, [owner.address, operator.address, split.address], {
    kind: "uups",
    initializer: "initialize",
  });

  const Token = await ethers.getContractFactory("MockERC20");
  const core = await (await ethers.getContractFactory("MockCoreToken")).deploy();
  const club = await Token.deploy("Club", "CLUB");
  const weth = hopToken === "MockERC20"
    ? await Token.deploy("WETN", "WETN")
    : await (await ethers.getContractFactory(hopToken)).deploy();
  const v2 = await (await ethers.getContractFactory("MockUniswapV2Router")).deploy(weth, 2);
  const v3 = await (await ethers.getContractFactory("MockV3SwapRouter")).deploy(weth, 3);
  await weth.mint(v2, E("10000000"));
  await club.mint(v3, E("10000000"));

  await argus.setCoreToken(core);
  await argus.setPayToken(core, true, E("5000"), E("1832.04"), E("15000"));
  await argus.setBurnTokens([core, club], [5000, 5000], [BURN_FUNCTION, DEAD_ADDRESS]);
  await argus.setSwapRouter(v2);
  await argus.setV3Router(v3);
  await argus.setV3Route(core, club, [core, weth], FEE);

  await ethers.provider.send("hardhat_setBalance", [alice.address, ethers.toBeHex(E("1000000"))]);
  await core.mint(alice, E("1000000"));
  await core.connect(alice).approve(argus, ethers.MaxUint256);

  return { argus, core, club, weth, v2, v3, owner, operator, split, alice };
}

async function buyAnnualInCore(f) {
  await f.argus.connect(f.alice).subscribeAnnual(f.core, 1);
  return E("1832.04");
}

describe("ArgusV2 V3 final hop", function () {
  describe("split through V2 prefix + V3 hop", function () {
    it("burns 25% CORE, buys CLUB with 25% via CORE->WETN (V2) -> CLUB (V3), sends 50% to dev", async function () {
      const f = await deployFixture();
      const { argus, core, club, weth, v2, v3, operator, split } = f;
      const amount = await buyAnnualInCore(f);
      const supplyBefore = await core.totalSupply();

      await expect(argus.connect(operator).executeSplitForPeriod(core, amount, [1, 1], await deadline()))
        .to.emit(argus, "BurnExecuted")
        .withArgs(club.target, core.target, E("458.01"), E("2748.06"), DEAD_ADDRESS);

      expect(await core.balanceOf(split)).to.equal(E("916.02"));
      expect(supplyBefore - (await core.totalSupply())).to.equal(E("458.01"));
      expect(await argus.totalBurned(core)).to.equal(E("458.01"));
      // 458.01 CORE -> 916.02 WETN -> 2748.06 CLUB
      expect(await club.balanceOf(DEAD)).to.equal(E("2748.06"));
      expect(await argus.totalBurned(club)).to.equal(E("2748.06"));
      expect(await v3.lastFee()).to.equal(FEE);

      // nothing left behind: no hop token, no CLUB, no CORE, no allowances
      expect(await weth.balanceOf(argus)).to.equal(0);
      expect(await club.balanceOf(argus)).to.equal(0);
      expect(await core.balanceOf(argus)).to.equal(0);
      expect(await argus.escrowed(core)).to.equal(0);
      expect(await core.allowance(argus, v2)).to.equal(0);
      expect(await weth.allowance(argus, v3)).to.equal(0);
    });

    it("sells the hop amount actually received when the hop token is taxed", async function () {
      const f = await deployFixture({ hopToken: "FeeOnTransferERC20" });
      const { argus, core, club, weth, operator } = f;
      const amount = await buyAnnualInCore(f);

      await argus.connect(operator).executeSplitForPeriod(core, amount, [1, 1], await deadline());

      // V2 pays 916.02 hop, 1% tax -> 906.8598 received; the V3 hop sells exactly that -> x3 CLUB
      expect(await club.balanceOf(DEAD)).to.equal(E("2720.5794"));
      expect(await weth.balanceOf(argus)).to.equal(0);
    });
  });

  describe("failure is atomic and retryable", function () {
    it("a failing V3 hop rolls back the V2 prefix and records the slice as pending", async function () {
      const f = await deployFixture();
      const { argus, core, club, weth, v3, operator, split } = f;
      const amount = await buyAnnualInCore(f);
      await v3.setBroken(true);

      await expect(argus.connect(operator).executeSplitForPeriod(core, amount, [1, 1], await deadline()))
        .to.emit(argus, "BurnSliceFailed")
        .withArgs(core.target, club.target, E("458.01"));

      // CORE leg and dev share still went through
      expect(await core.balanceOf(split)).to.equal(E("916.02"));
      expect(await argus.totalBurned(core)).to.equal(E("458.01"));
      // CLUB slice kept as CORE, no stranded WETN
      expect(await argus.pendingBurn(core, club)).to.equal(E("458.01"));
      expect(await core.balanceOf(argus)).to.equal(E("458.01"));
      expect(await weth.balanceOf(argus)).to.equal(0);

      await v3.setBroken(false);
      await argus.connect(operator).retryPendingBurn(core, club, E("458.01"), E("2748.06"), await deadline());
      expect(await club.balanceOf(DEAD)).to.equal(E("2748.06"));
      expect(await argus.pendingBurn(core, club)).to.equal(0);
      expect(await core.balanceOf(argus)).to.equal(0);
    });

    it("a minOut above the route output fails the slice, not the split", async function () {
      const f = await deployFixture();
      const { argus, core, club, weth, operator } = f;
      const amount = await buyAnnualInCore(f);

      await argus.connect(operator).executeSplitForPeriod(core, amount, [1, E("2748.07")], await deadline());
      expect(await argus.pendingBurn(core, club)).to.equal(E("458.01"));
      expect(await weth.balanceOf(argus)).to.equal(0);

      await expect(
        argus.connect(operator).retryPendingBurn(core, club, E("458.01"), E("2748.07"), await deadline()),
      ).to.be.revertedWith("Retry swap failed");
    });

    it("an unset V3 router fails the slice instead of reverting", async function () {
      const f = await deployFixture();
      const { argus, core, club, operator } = f;
      const amount = await buyAnnualInCore(f);
      await argus.setV3Router(ethers.ZeroAddress);

      await argus.connect(operator).executeSplitForPeriod(core, amount, [1, 1], await deadline());
      expect(await argus.pendingBurn(core, club)).to.equal(E("458.01"));
    });
  });

  describe("native pay token", function () {
    it("V3-only (ETN paid as WETH9) and V2-prefixed native routes deliver CLUB and leave no ETN behind", async function () {
      const f = await deployFixture();
      const { argus, core, club, weth, alice, operator } = f;
      // CORE must stay in the registry, so give NATIVE a V2 CORE route from a CORE-funded router
      const v2Core = await (await ethers.getContractFactory("MockUniswapV2Router")).deploy(weth, 2);
      await core.mint(v2Core, E("1000000"));
      await argus.setSwapRouter(v2Core);
      await argus.setSwapPath(NATIVE, core, [weth, core]);
      await argus.setV3Route(NATIVE, club, [], FEE);
      await argus.connect(alice).subscribeAnnual(NATIVE, 1, { value: E("40000") });

      await argus.connect(operator).executeSplitForPeriod(NATIVE, E("40000"), [1, 1], await deadline());
      // pool 20000: CORE 10000 ETN -> 20000 CORE burned; CLUB 10000 ETN -> 30000 CLUB
      expect(await argus.totalBurned(core)).to.equal(E("20000"));
      expect(await club.balanceOf(DEAD)).to.equal(E("30000"));
      expect(await ethers.provider.getBalance(argus)).to.equal(0);

      // V2-prefixed native route: ETN -> CORE (V2), then the V3 hop sells that CORE into CLUB.
      await argus.setV3Route(NATIVE, club, [weth, core], FEE);
      await argus.connect(alice).subscribeAnnual(NATIVE, 1, { value: E("40000") });
      await argus.connect(operator).executeSplitForPeriod(NATIVE, E("40000"), [1, 1], await deadline());
      // CLUB 10000 ETN -> 20000 CORE -> 60000 CLUB
      expect(await club.balanceOf(DEAD)).to.equal(E("90000"));
      expect(await core.balanceOf(argus)).to.equal(0);
      expect(await ethers.provider.getBalance(argus)).to.equal(0);
    });
  });

  describe("configuration", function () {
    it("validates setV3Route and exposes the route for quoting", async function () {
      const f = await deployFixture();
      const { argus, core, club, weth, alice } = f;
      await expect(argus.connect(alice).setV3Route(core, club, [core, weth], FEE)).to.be.reverted;
      await expect(argus.connect(alice).setV3Router(alice.address)).to.be.reverted;
      await expect(argus.setV3Route(core, club, [core, weth], 0)).to.be.revertedWith("Zero fee");
      await expect(argus.setV3Route(core, core, [], FEE)).to.be.revertedWith("Pay token equals burn token");
      await expect(argus.setV3Route(core, club, [weth, core], FEE)).to.be.revertedWith("Bad path start");
      await expect(argus.setV3Route(core, club, [core, club], FEE)).to.be.revertedWith("V2 prefix ends at burn token");
      await expect(argus.setV3Route(core, club, [core, weth, core], FEE)).to.be.revertedWith("V2 prefix loops");
      await expect(argus.setV3Route(core, club, [core], FEE)).to.be.revertedWith("Bad path length");

      const [path, fee, tokenIn] = await argus.getSwapRoute(core, club);
      expect([...path]).to.deep.equal([core.target, weth.target]);
      expect(fee).to.equal(FEE);
      expect(tokenIn).to.equal(weth.target);

      await argus.setV3Route(NATIVE, club, [], 10000);
      const [p2, fee2, in2] = await argus.getSwapRoute(NATIVE, club);
      expect(p2.length).to.equal(0);
      expect(fee2).to.equal(10000);
      expect(in2).to.equal(weth.target);
    });

    it("setSwapPath turns a route back into V2-only", async function () {
      const f = await deployFixture();
      const { argus, core, club } = f;
      await argus.setSwapPath(core, club, [core, club]);
      expect(await argus.v3HopFee(core, club)).to.equal(0);
      const [, fee, tokenIn] = await argus.getSwapRoute(core, club);
      expect(fee).to.equal(0);
      expect(tokenIn).to.equal(ethers.ZeroAddress);
    });

    it("rejects a V3 router of zero at configuration time and outside callers of executeV3Route", async function () {
      const f = await deployFixture();
      const { argus, core, club, alice } = f;
      await expect(
        argus.connect(alice).executeV3Route(core, club, 1, 1, await deadline()),
      ).to.be.revertedWith("Only self");
      await argus.setV3Router(ethers.ZeroAddress);
      await expect(argus.setV3Route(core, club, [], FEE)).to.be.revertedWith("V3 router not set");
    });
  });

  describe("upgrade from the deployed implementation", function () {
    it("keeps escrow, registry, routes and roles, then splits through the V3 hop", async function () {
      const [owner, operator, split, alice] = await ethers.getSigners();
      const Deployed = await ethers.getContractFactory("ArgusV2Deployed");
      const proxy = await upgrades.deployProxy(Deployed, [owner.address, operator.address, split.address], {
        kind: "uups",
        initializer: "initialize",
      });

      const Token = await ethers.getContractFactory("MockERC20");
      const core = await (await ethers.getContractFactory("MockCoreToken")).deploy();
      const club = await Token.deploy("Club", "CLUB");
      const weth = await Token.deploy("WETN", "WETN");
      const v2 = await (await ethers.getContractFactory("MockUniswapV2Router")).deploy(weth, 2);
      const v3 = await (await ethers.getContractFactory("MockV3SwapRouter")).deploy(weth, 3);
      await weth.mint(v2, E("10000000"));
      await club.mint(v3, E("10000000"));

      // Pre-upgrade state as on mainnet: CORE paid, [CORE, CLUB] V2 path set (unroutable), escrow held.
      await proxy.setCoreToken(core);
      await proxy.setPayToken(core, true, E("5000"), E("1832.04"), E("15000"));
      await proxy.setBurnTokens([core, club], [5000, 5000], [BURN_FUNCTION, DEAD_ADDRESS]);
      await proxy.setSwapRouter(v2);
      await proxy.setSwapPath(core, club, [core, club]);
      await core.mint(alice, E("10000"));
      await core.connect(alice).approve(proxy, ethers.MaxUint256);
      await proxy.connect(alice).subscribeAnnual(core, 1);
      const expiry = await proxy.annualMembershipExpiry(alice.address);

      // Pause, upgrade (hardhat-upgrades validates the storage layout here), unpause.
      await proxy.setPaused(true);
      const argus = await upgrades.upgradeProxy(proxy, await ethers.getContractFactory("ArgusV2"), { kind: "uups" });
      expect(argus.target).to.equal(proxy.target);

      expect(await argus.escrowed(core)).to.equal(E("1832.04"));
      expect(await argus.operator()).to.equal(operator.address);
      expect(await argus.owner()).to.equal(owner.address);
      expect(await argus.splitDestination()).to.equal(split.address);
      expect(await argus.devShareBps()).to.equal(DEV_BPS);
      expect(await argus.coreToken()).to.equal(core.target);
      expect(await argus.annualMembershipExpiry(alice.address)).to.equal(expiry);
      expect(await argus.burnTokenList(1)).to.equal(club.target);
      expect([...(await argus.getSwapPath(core, club))]).to.deep.equal([core.target, club.target]);
      expect(await argus.v3Router()).to.equal(ethers.ZeroAddress);
      expect(await argus.v3HopFee(core, club)).to.equal(0);
      expect(await argus.paused()).to.equal(true);

      await argus.setV3Router(v3);
      await argus.setV3Route(core, club, [core, weth], FEE);
      await argus.setPaused(false);

      await argus.connect(operator).executeSplitForPeriod(core, E("1822.04"), [1, 1], await deadline());
      // dev 911.02; CORE 455.51 burned; CLUB 455.51 CORE -> 911.02 WETN -> 2733.06 CLUB
      expect(await core.balanceOf(split)).to.equal(E("911.02"));
      expect(await argus.totalBurned(core)).to.equal(E("455.51"));
      expect(await club.balanceOf(DEAD)).to.equal(E("2733.06"));
      expect(await argus.escrowed(core)).to.equal(E("10"));
      expect(await weth.balanceOf(argus)).to.equal(0);
    });
  });
});
