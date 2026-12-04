const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");

const E = (n) => ethers.parseEther(n);
const NATIVE = ethers.ZeroAddress;
const PAST = 1n;
const ZERO_NODE = ethers.ZeroHash;

function claim(periodEnd = PAST, periodType = 0, year = 2025) {
  return { periodType, year, periodEnd };
}

async function deployFixture() {
  const [owner, operator, split, alice, bob, carol] = await ethers.getSigners();

  const ArgusV2 = await ethers.getContractFactory("ArgusV2");
  const argus = await upgrades.deployProxy(ArgusV2, [owner.address, operator.address, split.address], {
    kind: "uups",
    initializer: "initialize",
  });

  const Token = await ethers.getContractFactory("MockERC20");
  const CoreToken = await ethers.getContractFactory("MockCoreToken");
  const core = await CoreToken.deploy();
  const pay = await Token.deploy("Pay", "PAY");
  const weth = await Token.deploy("WETH", "WETH");
  const dead = await Token.deploy("Dead", "DEAD");
  const burn2 = await CoreToken.deploy();
  const router = await (await ethers.getContractFactory("MockUniswapV2Router")).deploy(weth, 2);
  for (const t of [core, burn2]) await t.mint(router, E("1000000"));
  await dead.mint(router, E("1000000"));

  const erevos = await (await ethers.getContractFactory("MockErevosShares")).deploy();
  const market = await (await ethers.getContractFactory("MockMarketplaceLite")).deploy();
  const nameWrapper = await (await ethers.getContractFactory("MockNameWrapperLite")).deploy();

  await argus.setCoreToken(core);
  await argus.setCoreDiscountBps(2000);
  await argus.setPayToken(core, true, E("5000"), E("40000"), E("15000"));
  await argus.setPayToken(pay, true, E("5000"), E("40000"), E("15000"));

  for (const s of [alice, bob, carol]) {
    await ethers.provider.send("hardhat_setBalance", [s.address, ethers.toBeHex(E("1000000"))]);
    for (const t of [core, pay]) {
      await t.mint(s, E("1000000"));
      await t.connect(s).approve(argus, ethers.MaxUint256);
    }
  }

  return { argus, core, pay, weth, dead, burn2, router, erevos, market, nameWrapper, owner, operator, split, alice, bob, carol, ArgusV2 };
}

describe("ArgusV2 (Phase 2)", function () {
  describe("initialization and upgrades", function () {
    it("cannot be re-initialized, and the implementation cannot be initialized", async function () {
      const { argus, owner, operator, split } = await deployFixture();
      await expect(argus.initialize(owner.address, operator.address, split.address)).to.be.reverted;

      const impl = await (await ethers.getContractFactory("ArgusV2")).deploy();
      await expect(impl.initialize(owner.address, operator.address, split.address)).to.be.reverted;
    });

    it("only the owner can upgrade", async function () {
      const { argus, alice, ArgusV2 } = await deployFixture();
      const impl = await ArgusV2.deploy();
      await expect(argus.connect(alice).upgradeToAndCall(await impl.getAddress(), "0x")).to.be.reverted;
    });
  });

  describe("native PnL pricing", function () {
    it("full price, multi-buy and discounted totals", async function () {
      const { argus, alice } = await deployFixture();
      expect(await argus.quotePnlPeriods(NATIVE, alice.address, 1, ZERO_NODE)).to.equal(E("15000"));
      expect(await argus.quotePnlPeriods(NATIVE, alice.address, 3, ZERO_NODE)).to.equal(E("35000"));

      await argus.setWhitelisted(alice.address, true);
      expect(await argus.quotePnlPeriods(NATIVE, alice.address, 3, ZERO_NODE)).to.equal(E("22500"));
    });
  });

  describe("CORE discount stacking", function () {
    it("applies on top of multi-buy with no discount path", async function () {
      const { argus, core, carol } = await deployFixture();
      // (15000 + 10000 + 10000) * 0.8
      expect(await argus.quotePnlPeriods(core, carol.address, 3, ZERO_NODE)).to.equal(E("28000"));
    });

    it("applies on top of whitelist discount", async function () {
      const { argus, core, bob } = await deployFixture();
      await argus.setWhitelisted(bob.address, true);
      // 7500 * 0.8
      expect(await argus.quotePnlPeriods(core, bob.address, 1, ZERO_NODE)).to.equal(E("6000"));
    });

    it("applies on top of ErevosShares discount", async function () {
      const { argus, core, erevos, carol } = await deployFixture();
      await argus.setErevosShares(erevos);
      await erevos.mint(carol.address);
      expect(await argus.quotePnlPeriods(core, carol.address, 1, ZERO_NODE)).to.equal(E("6000"));
    });

    it("applies on top of activated-domain discount", async function () {
      const { argus, core, market, nameWrapper, carol } = await deployFixture();
      const node = ethers.keccak256(ethers.toUtf8Bytes("carol.etn"));
      await argus.setMarketplace(market);
      await argus.setNameWrapper(nameWrapper);
      await market.setActivated(node, true);
      await nameWrapper.setOwner(BigInt(node), carol.address);
      expect(await argus.quotePnlPeriods(core, carol.address, 1, node)).to.equal(E("6000"));
    });

    it("applies on top of annual membership discount (bought in CORE)", async function () {
      const { argus, core, carol } = await deployFixture();
      await argus.connect(carol).subscribeAnnual(core, 1);
      // 40000 * 0.8 = 32000 CORE
      expect(await core.balanceOf(argus)).to.equal(E("32000"));
      expect(await argus.quotePnlPeriods(core, carol.address, 1, ZERO_NODE)).to.equal(E("6000"));
    });

    it("rejects a CORE discount above 100%", async function () {
      const { argus } = await deployFixture();
      await expect(argus.setCoreDiscountBps(10001)).to.be.revertedWith("Discount above 100%");
    });
  });

  describe("memberships", function () {
    it("CORE monthly membership is discounted and escrowed", async function () {
      const { argus, core, carol } = await deployFixture();
      await expect(argus.connect(carol).subscribe(core, 2))
        .to.emit(argus, "MembershipPurchased")
        .withArgs(carol.address, core.target, 2, E("8000"), anyValue);
      expect(await argus.escrowed(core)).to.equal(E("8000"));
      expect(await argus.isMembershipActive(carol.address)).to.equal(true);
    });

    it("native annual membership is escrowed at full price", async function () {
      const { argus, alice } = await deployFixture();
      await argus.connect(alice).subscribeAnnual(NATIVE, 1, { value: E("40000") });
      expect(await argus.escrowed(NATIVE)).to.equal(E("40000"));
      expect(await argus.isAnnualMember(alice.address)).to.equal(true);
    });
  });

  describe("PnL purchase payments", function () {
    it("refunds native overpayment and escrows exactly the total", async function () {
      const { argus, alice } = await deployFixture();
      await expect(
        argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, [claim()], ZERO_NODE, { value: E("20000") }),
      ).to.changeEtherBalance(alice, -E("15000"));
      expect(await argus.escrowed(NATIVE)).to.equal(E("15000"));
    });

    it("ERC20 purchase pulls and escrows exactly the total", async function () {
      const { argus, pay, alice } = await deployFixture();
      await argus.connect(alice).purchasePnlPeriods(pay, alice.address, [claim(), claim(PAST, 0, 2024)], ZERO_NODE);
      // 15000 + 10000
      expect(await argus.escrowed(pay)).to.equal(E("25000"));
      expect(await pay.balanceOf(argus)).to.equal(E("25000"));
    });

    it("emits PnlPeriodPurchased with the paid token and per-period price", async function () {
      const { argus, pay, alice } = await deployFixture();
      await expect(argus.connect(alice).purchasePnlPeriods(pay, alice.address, [claim()], ZERO_NODE))
        .to.emit(argus, "PnlPeriodPurchased")
        .withArgs(alice.address, alice.address, pay.target, 0, 2025, PAST, E("15000"));
    });

    it("reverts when a period has not ended", async function () {
      const { argus, alice } = await deployFixture();
      const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
      await expect(
        argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, [claim(now + 1000n)], ZERO_NODE, {
          value: E("15000"),
        }),
      ).to.be.revertedWith("Period has not ended yet");
    });

    it("reverts above the 12-period cap", async function () {
      const { argus, alice } = await deployFixture();
      const periods = Array.from({ length: 13 }, () => claim());
      await expect(
        argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, periods, ZERO_NODE, { value: E("999999") }),
      ).to.be.revertedWith("Too many periods in one purchase");
    });

    it("reverts when ETN is sent with an ERC20 payment", async function () {
      const { argus, pay, alice } = await deployFixture();
      await expect(
        argus.connect(alice).purchasePnlPeriods(pay, alice.address, [claim()], ZERO_NODE, { value: 1n }),
      ).to.be.revertedWith("ERC20 payment takes no ETN");
    });

    it("reverts for a disabled pay token and keeps its prices", async function () {
      const { argus, pay, alice } = await deployFixture();
      await argus.setPayTokenEnabled(pay, false);
      await expect(
        argus.connect(alice).purchasePnlPeriods(pay, alice.address, [claim()], ZERO_NODE),
      ).to.be.revertedWith("Pay token not enabled");
      const pt = await argus.payTokens(pay);
      expect(pt.pnlPricePerPeriod).to.equal(E("15000"));
    });

    it("reverts while paused", async function () {
      const { argus, alice } = await deployFixture();
      await argus.setPaused(true);
      await expect(
        argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, [claim()], ZERO_NODE, { value: E("15000") }),
      ).to.be.revertedWith("Premium subscription paused");
    });

    it("reverts for an underpayment in native ETN", async function () {
      const { argus, alice } = await deployFixture();
      await expect(
        argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, [claim()], ZERO_NODE, { value: E("1") }),
      ).to.be.revertedWith("Insufficient payment");
    });
  });

  describe("access control", function () {
    it("non-owner cannot change pay token prices", async function () {
      const { argus, alice } = await deployFixture();
      await expect(argus.connect(alice).setPayToken(NATIVE, true, 1, 1, 1)).to.be.reverted;
    });
  });
});

async function deadline() {
  return BigInt((await ethers.provider.getBlock("latest")).timestamp) + 3600n;
}

async function configureBurn(f) {
  const { argus, core, pay, weth, dead, burn2, router } = f;
  await argus.setSwapRouter(router);
  await argus.setBurnTokens([core, burn2, dead], [5000, 3000, 2000], [0, 0, 1]);
  await argus.setSwapPath(NATIVE, core, [weth, core]);
  await argus.setSwapPath(NATIVE, burn2, [weth, burn2]);
  await argus.setSwapPath(NATIVE, dead, [weth, dead]);
  await argus.setSwapPath(pay, core, [pay, core]);
  await argus.setSwapPath(pay, burn2, [pay, burn2]);
  await argus.setSwapPath(pay, dead, [pay, dead]);
  await argus.setSwapPath(core, burn2, [core, burn2]);
  await argus.setSwapPath(core, dead, [core, dead]);
}

describe("ArgusV2 burn registry, split and refund (Phase 3)", function () {
  describe("burn registry and routing", function () {
    it("validates bps sum, duplicates and CORE registration", async function () {
      const f = await deployFixture();
      const { argus, core, burn2, dead } = f;
      await expect(argus.setBurnTokens([core], [9999], [0])).to.be.revertedWith("Bps must sum to 10000");
      await expect(argus.setBurnTokens([core, core], [5000, 5000], [0, 0])).to.be.revertedWith("Duplicate burn token");
      await expect(argus.setBurnTokens([burn2], [10000], [0])).to.be.revertedWith("CORE must be a burn token");
      await expect(argus.setBurnTokens([core], [10000], [1])).to.be.revertedWith("CORE must use BURN_FUNCTION");
      await expect(argus.setBurnTokens([core, dead], [0, 10000], [0, 1])).to.be.revertedWith("Zero bps");
    });

    it("replaces the whole set and clears removed entries", async function () {
      const f = await deployFixture();
      const { argus, core, burn2, dead } = f;
      await configureBurn(f);
      await expect(argus.setBurnTokens([core, burn2], [5000, 5000], [0, 0]))
        .to.emit(argus, "BurnTokensUpdated");
      expect((await argus.burnTokens(dead)).bps).to.equal(0);
      expect(await argus.burnTokenList(1)).to.equal(burn2.target);
    });

    it("only the owner can change the registry", async function () {
      const f = await deployFixture();
      await expect(f.argus.connect(f.alice).setBurnTokens([f.core], [10000], [0])).to.be.reverted;
    });

    it("validates swap paths", async function () {
      const f = await deployFixture();
      const { argus, core, pay, weth, dead } = f;
      await argus.setSwapRouter(f.router);
      await expect(argus.setSwapPath(pay, core, [dead, core])).to.be.revertedWith("Bad path start");
      await expect(argus.setSwapPath(pay, core, [pay, dead])).to.be.revertedWith("Bad path end");
      await expect(argus.setSwapPath(NATIVE, core, [pay, core])).to.be.revertedWith("Bad path start");
      await expect(argus.setSwapPath(pay, pay, [pay, pay])).to.be.revertedWith("Pay token equals burn token");
      await argus.setSwapPath(NATIVE, core, [weth, core]);
    });

    it("caps the dev share at 5000 bps", async function () {
      const { argus } = await deployFixture();
      await expect(argus.setDevShareBps(5001)).to.be.revertedWith("Dev share above cap");
      await argus.setDevShareBps(4000);
      expect(await argus.devShareBps()).to.equal(4000);
    });
  });

  describe("split", function () {
    it("native: dev share to splitDestination, pool by bps, remainder to last token, no dust", async function () {
      const f = await deployFixture();
      const { argus, dead, burn2, core, operator, split, alice } = f;
      await configureBurn(f);
      await argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, [claim()], ZERO_NODE, { value: E("15000") });

      await expect(
        argus.connect(operator).executeSplitForPeriod(NATIVE, E("15000"), [1, 1, 1], await deadline()),
      ).to.changeEtherBalance(split, E("7500"));

      // pool 7500: core 3750 -> 7500 CORE burned; burn2 2250 -> 4500 burned; dead remainder 1500 -> 3000 sent to dead
      expect(await argus.totalBurned(core)).to.equal(E("7500"));
      expect(await argus.totalBurned(burn2)).to.equal(E("4500"));
      expect(await dead.balanceOf("0x000000000000000000000000000000000000dEaD")).to.equal(E("3000"));
      expect(await argus.escrowed(NATIVE)).to.equal(0);
      expect(await ethers.provider.getBalance(argus.target)).to.equal(0);
    });

    it("ERC20: sells the pay token into each burn token and resets the router allowance", async function () {
      const f = await deployFixture();
      const { argus, pay, core, operator, alice, router } = f;
      await configureBurn(f);
      await argus.connect(alice).purchasePnlPeriods(pay, alice.address, [claim()], ZERO_NODE);

      await argus.connect(operator).executeSplitForPeriod(pay, E("15000"), [1, 1, 1], await deadline());

      expect(await argus.totalBurned(core)).to.equal(E("7500"));
      expect(await pay.allowance(argus.target, router.target)).to.equal(0);
      expect(await pay.balanceOf(f.split)).to.equal(E("7500"));
    });

    it("CORE paid in CORE: CORE slice is burned directly, others are swapped", async function () {
      const f = await deployFixture();
      const { argus, core, burn2, dead, operator, alice } = f;
      await configureBurn(f);
      // 15000 * 0.8 = 12000 CORE
      await argus.connect(alice).purchasePnlPeriods(core, alice.address, [claim()], ZERO_NODE);

      await argus.connect(operator).executeSplitForPeriod(core, E("12000"), [1, 1, 1], await deadline());

      // dev 6000 CORE; pool 6000: core 3000 burned directly; burn2 1800 -> 3600; dead 1200 -> 2400 to dead
      expect(await argus.totalBurned(core)).to.equal(E("3000"));
      expect(await argus.totalBurned(burn2)).to.equal(E("3600"));
      expect(await dead.balanceOf("0x000000000000000000000000000000000000dEaD")).to.equal(E("2400"));
    });

    it("failed swap is isolated, recorded as pending, and can be retried", async function () {
      const f = await deployFixture();
      const { argus, pay, burn2, operator, alice } = f;
      await configureBurn(f);
      await argus.connect(alice).purchasePnlPeriods(pay, alice.address, [claim()], ZERO_NODE);

      await expect(
        argus.connect(operator).executeSplitForPeriod(pay, E("15000"), [1, E("1000000"), 1], await deadline()),
      ).to.emit(argus, "BurnSliceFailed").withArgs(pay.target, burn2.target, E("2250"));

      expect(await argus.totalBurned(burn2)).to.equal(0);
      expect(await argus.pendingBurn(pay, burn2)).to.equal(E("2250"));
      expect(await argus.pendingBurnByPayToken(pay)).to.equal(E("2250"));
      expect(await pay.balanceOf(argus.target)).to.equal(E("2250"));

      await expect(
        argus.connect(operator).retryPendingBurn(pay, burn2, E("2250"), E("1000000"), await deadline()),
      ).to.be.revertedWith("Retry swap failed");

      await argus.connect(operator).retryPendingBurn(pay, burn2, E("2250"), 1, await deadline());
      expect(await argus.totalBurned(burn2)).to.equal(E("4500"));
      expect(await argus.pendingBurn(pay, burn2)).to.equal(0);
      expect(await argus.pendingBurnByPayToken(pay)).to.equal(0);
    });

    it("blocks removing a burn token that still has pending slices", async function () {
      const f = await deployFixture();
      const { argus, core, pay, burn2, operator, alice } = f;
      await configureBurn(f);
      await argus.connect(alice).purchasePnlPeriods(pay, alice.address, [claim()], ZERO_NODE);
      await argus.connect(operator).executeSplitForPeriod(pay, E("15000"), [1, E("1000000"), 1], await deadline());

      await expect(argus.setBurnTokens([core], [10000], [0])).to.be.revertedWith("Pending slices for removed token");
      expect(await pay.balanceOf(argus.target)).to.equal(E("2250"));
      expect(await burn2.balanceOf(argus.target)).to.equal(0);
    });

    it("rejects minOuts length mismatch, zero minOut, and amounts above escrow", async function () {
      const f = await deployFixture();
      const { argus, pay, operator, alice } = f;
      await configureBurn(f);
      await argus.connect(alice).purchasePnlPeriods(pay, alice.address, [claim()], ZERO_NODE);

      await expect(
        argus.connect(operator).executeSplitForPeriod(pay, E("15000"), [1, 1], await deadline()),
      ).to.be.revertedWith("minOuts length mismatch");
      await expect(
        argus.connect(operator).executeSplitForPeriod(pay, E("15000"), [0, 1, 1], await deadline()),
      ).to.be.revertedWith("minOut required");
      await expect(
        argus.connect(operator).executeSplitForPeriod(pay, E("15001"), [1, 1, 1], await deadline()),
      ).to.be.revertedWith("Exceeds escrow");
    });

    it("only the operator can split, and not while paused", async function () {
      const f = await deployFixture();
      const { argus, operator, alice } = f;
      await configureBurn(f);
      await argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, [claim()], ZERO_NODE, { value: E("15000") });

      await expect(
        argus.connect(alice).executeSplitForPeriod(NATIVE, E("15000"), [1, 1, 1], await deadline()),
      ).to.be.revertedWith("Not operator");

      await argus.setPaused(true);
      await expect(
        argus.connect(operator).executeSplitForPeriod(NATIVE, E("15000"), [1, 1, 1], await deadline()),
      ).to.be.revertedWith("Premium subscription paused");
    });
  });

  describe("refund and rescue", function () {
    it("refund decrements escrow and pays the buyer, and cannot exceed escrow", async function () {
      const f = await deployFixture();
      const { argus, operator, alice } = f;
      await argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, [claim()], ZERO_NODE, { value: E("15000") });

      await expect(argus.connect(operator).refundPnlPeriod(NATIVE, alice.address, E("15000"))).to.changeEtherBalance(
        alice,
        E("15000"),
      );
      expect(await argus.escrowed(NATIVE)).to.equal(0);
      await expect(argus.connect(operator).refundPnlPeriod(NATIVE, alice.address, 1)).to.be.revertedWith("Exceeds escrow");
    });

    it("rescue can only take the surplus above escrow and pending burns", async function () {
      const f = await deployFixture();
      const { argus, pay, owner, alice } = f;
      await argus.connect(alice).purchasePnlPeriods(pay, alice.address, [claim()], ZERO_NODE);
      await pay.mint(argus.target, E("100"));

      await expect(argus.rescueToken(pay, owner.address, E("101"))).to.be.revertedWith("Would touch escrow");
      const before = await pay.balanceOf(owner.address);
      await argus.rescueToken(pay, owner.address, E("100"));
      expect((await pay.balanceOf(owner.address)) - before).to.equal(E("100"));
      expect(await argus.escrowed(pay)).to.equal(E("15000"));
    });
  });
});
