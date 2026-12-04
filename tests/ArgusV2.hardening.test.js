const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");

const E = (n) => ethers.parseEther(n);
const NATIVE = ethers.ZeroAddress;
const ZERO_NODE = ethers.ZeroHash;
const claim = (periodEnd = 1n) => ({ periodType: 0, year: 2025, periodEnd });

async function deployArgus() {
  const [owner, operator, split, alice, bob] = await ethers.getSigners();
  for (const s of [alice, bob]) {
    await ethers.provider.send("hardhat_setBalance", [s.address, ethers.toBeHex(E("1000000"))]);
  }
  const ArgusV2 = await ethers.getContractFactory("ArgusV2");
  const argus = await upgrades.deployProxy(ArgusV2, [owner.address, operator.address, split.address], {
    kind: "uups",
    initializer: "initialize",
  });
  return { argus, owner, operator, split, alice, bob, ArgusV2 };
}

function revertReason(data) {
  return ethers.AbiCoder.defaultAbiCoder().decode(["string"], ethers.dataSlice(data, 4))[0];
}

describe("ArgusV2 hardening", function () {
  describe("upgrade storage preservation", function () {
    it("keeps escrow, config, roles and whitelist across an upgrade, and appends new storage", async function () {
      const { argus, owner, operator, alice, bob } = await deployArgus();
      await argus.setWhitelisted(bob.address, true);
      await argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, [claim()], ZERO_NODE, { value: E("15000") });

      const Upgraded = await ethers.getContractFactory("ArgusV2Upgraded", owner);
      const upgraded = await upgrades.upgradeProxy(await argus.getAddress(), Upgraded, {
        kind: "uups",
        // Test double only: the plugin's missing-initializer rule doesn't apply to an append-only upgrade.
        unsafeAllow: ["missing-initializer"],
      });

      expect(await upgraded.escrowed(NATIVE)).to.equal(E("15000"));
      expect(await upgraded.operator()).to.equal(operator.address);
      expect((await upgraded.payTokens(NATIVE)).pnlPricePerPeriod).to.equal(E("15000"));
      expect(await upgraded.whitelisted(bob.address)).to.equal(true);
      expect(await upgraded.owner()).to.equal(owner.address);

      expect(await upgraded.newVar()).to.equal(0);
      await upgraded.setNewVar(7);
      expect(await upgraded.newVar()).to.equal(7);
    });
  });

  describe("re-entrancy", function () {
    it("blocks re-entry into purchasePnlPeriods from the refund hook", async function () {
      const { argus, alice } = await deployArgus();
      const caller = await (await ethers.getContractFactory("ReentrantCaller")).deploy();
      const reentry = argus.interface.encodeFunctionData("purchasePnlPeriods", [
        NATIVE,
        await caller.getAddress(),
        [claim()],
        ZERO_NODE,
      ]);

      // Overpays by 5000 so the refund hook fires while the outer purchase is still in progress.
      await caller.connect(alice).buy(await argus.getAddress(), [claim()], reentry, { value: E("20000") });

      expect(await caller.reentryOk()).to.equal(false);
      expect(revertReason(await caller.reentryData())).to.equal("Reentrant call");
      expect(await argus.escrowed(NATIVE)).to.equal(E("15000"));
    });

    it("blocks re-entry into refundPnlPeriod from the payout hook", async function () {
      const { argus, alice } = await deployArgus();
      const caller = await (await ethers.getContractFactory("ReentrantCaller")).deploy();
      await argus.connect(alice).purchasePnlPeriods(NATIVE, alice.address, [claim()], ZERO_NODE, { value: E("15000") });
      await argus.setOperator(await caller.getAddress());

      const reentry = argus.interface.encodeFunctionData("refundPnlPeriod", [NATIVE, await caller.getAddress(), E("1")]);
      await caller.connect(alice).refund(await argus.getAddress(), E("15000"), reentry);

      expect(await caller.reentryOk()).to.equal(false);
      expect(revertReason(await caller.reentryData())).to.equal("Reentrant call");
      expect(await argus.escrowed(NATIVE)).to.equal(0);
    });
  });

  describe("fee-on-transfer tokens", function () {
    it("rejects a payment that the recipient receives short, and escrows nothing", async function () {
      const { argus, alice } = await deployArgus();
      const fot = await (await ethers.getContractFactory("FeeOnTransferERC20")).deploy();
      await argus.setPayToken(await fot.getAddress(), true, E("5000"), E("40000"), E("15000"));
      await fot.mint(alice.address, E("100000"));
      await fot.connect(alice).approve(await argus.getAddress(), ethers.MaxUint256);

      await expect(
        argus.connect(alice).purchasePnlPeriods(await fot.getAddress(), alice.address, [claim()], ZERO_NODE),
      ).to.be.revertedWith("Short ERC20 transfer");
      expect(await argus.escrowed(await fot.getAddress())).to.equal(0);
    });
  });
});
