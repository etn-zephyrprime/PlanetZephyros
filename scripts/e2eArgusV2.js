// End-to-end check of a deployed ArgusV2 on testnet:
// purchase -> split -> forced slice failure -> retry -> refund.
//
//   ARGUS_PROXY=0x... OPERATOR_PRIVATE_KEY=0x... npx hardhat run scripts/e2eArgusV2.js --network electroneumTestnet
//
// The buyer is the deployer account (DEPLOYER_PRIVATE_KEY). OPERATOR_PRIVATE_KEY must belong to the
// operator configured on the proxy. Needs testnet ETN for three native PnL periods plus gas.
// Minimum outputs are 1 here because the testnet router is a fixed-rate mock. Use live quotes on mainnet.

const assert = require("assert");
const { ethers } = require("hardhat");

const ZERO = ethers.ZeroAddress;
const ZERO_NODE = ethers.ZeroHash;
const DEV_BPS = 5000n;
const BPS = 10000n;

function findEvent(receipt, iface, name) {
  for (const log of receipt.logs) {
    const parsed = iface.parseLog(log);
    if (parsed && parsed.name === name) return parsed;
  }
  return null;
}

async function main() {
  const proxyAddress = process.env.ARGUS_PROXY;
  if (!proxyAddress) throw new Error("Set ARGUS_PROXY to the deployed proxy address");
  if (!process.env.OPERATOR_PRIVATE_KEY) throw new Error("Set OPERATOR_PRIVATE_KEY to the operator's key");

  const [buyer] = await ethers.getSigners();
  const operator = new ethers.Wallet(process.env.OPERATOR_PRIVATE_KEY, ethers.provider);
  const argus = await ethers.getContractAt("ArgusV2", proxyAddress, buyer);
  const argusAsOperator = argus.connect(operator);
  const iface = argus.interface;

  assert.equal(await argus.operator(), operator.address, "OPERATOR_PRIVATE_KEY is not the configured operator");

  const router = await ethers.getContractAt("IUniswapV2Router02Lite", await argus.swapRouter());
  const weth = await router.WETH();
  const burnTokens = [];
  for (let i = 0; ; i++) {
    try {
      burnTokens.push(await argus.burnTokenList(i));
    } catch {
      break;
    }
  }
  const bps = await Promise.all(burnTokens.map(async (t) => (await argus.burnTokens(t)).bps));
  const core = await argus.coreToken();
  assert.ok(burnTokens.includes(core), "CORE is not a burn token");
  console.log(`Burn tokens: ${burnTokens.join(", ")} (bps ${bps.join(", ")}), WETH ${weth}`);

  const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
  const deadline = now + 3600n;
  const periodEnd = now - 86400n;
  const price = (await argus.payTokens(ZERO)).pnlPricePerPeriod;
  const minOuts = burnTokens.map(() => 1n);
  const period = { periodType: 0, year: 2024, periodEnd };

  // 1. Purchase
  const escrowBefore = await argus.escrowed(ZERO);
  const buy1 = await (
    await argus.purchasePnlPeriods(ZERO, buyer.address, [period], ZERO_NODE, { value: price })
  ).wait();
  assert.ok(findEvent(buy1, iface, "PnlPeriodPurchased"), "PnlPeriodPurchased not emitted");
  assert.equal(await argus.escrowed(ZERO), escrowBefore + price, "escrow did not increase by the price");
  console.log("1. Purchase OK");

  // 2. Split the first purchase
  const dev = (price * DEV_BPS) / BPS;
  const burnedBefore = await argus.totalBurned(core);
  const split1 = await (await argusAsOperator.executeSplitForPeriod(ZERO, price, minOuts, deadline)).wait();
  assert.ok(findEvent(split1, iface, "PnlPeriodSplitExecuted"), "PnlPeriodSplitExecuted not emitted");
  assert.ok((await argus.totalBurned(core)) > burnedBefore, "CORE burn did not increase");
  console.log(`2. Split OK (dev share ${ethers.formatEther(dev)} ETN)`);

  // 3. Purchase a second period and force one slice to fail
  await (await argus.purchasePnlPeriods(ZERO, buyer.address, [period], ZERO_NODE, { value: price })).wait();
  const pool = price - dev;
  const failIndex = burnTokens.findIndex((t) => t !== core);
  const failToken = burnTokens[failIndex];
  const expectedSlice = failIndex === burnTokens.length - 1 ? null : (pool * bps[failIndex]) / BPS;
  const forcedMinOuts = burnTokens.map((_, i) => (i === failIndex ? ethers.parseEther("1000000000") : 1n));
  const split2 = await (await argusAsOperator.executeSplitForPeriod(ZERO, price, forcedMinOuts, deadline)).wait();
  const failed = findEvent(split2, iface, "BurnSliceFailed");
  assert.ok(failed, "BurnSliceFailed not emitted for the forced slice");
  const pending = await argus.pendingBurn(ZERO, failToken);
  assert.ok(pending > 0n, "failed slice was not recorded as pending");
  if (expectedSlice !== null) assert.equal(pending, expectedSlice, "pending amount does not match the slice");
  console.log(`3. Forced failure recorded: ${ethers.formatEther(pending)} ETN pending for ${failToken}`);

  // 4. Retry the failed slice with a real minimum
  await (await argusAsOperator.retryPendingBurn(ZERO, failToken, pending, 1n, deadline)).wait();
  assert.equal(await argus.pendingBurn(ZERO, failToken), 0n, "pending not cleared after retry");
  assert.equal(await argus.pendingBurnByPayToken(ZERO), 0n, "pending total not cleared after retry");
  console.log("4. Retry OK");

  // 5. Refund a third period
  await (await argus.purchasePnlPeriods(ZERO, buyer.address, [period], ZERO_NODE, { value: price })).wait();
  const escrowBeforeRefund = await argus.escrowed(ZERO);
  const refund = await (await argusAsOperator.refundPnlPeriod(ZERO, buyer.address, price)).wait();
  assert.ok(findEvent(refund, iface, "PnlPeriodRefunded"), "PnlPeriodRefunded not emitted");
  assert.equal(await argus.escrowed(ZERO), escrowBeforeRefund - price, "escrow not reduced by refund");
  console.log("5. Refund OK");

  console.log("End-to-end checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
