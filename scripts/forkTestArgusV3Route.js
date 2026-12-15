// Rehearses the ArgusV2 V3-route upgrade on a LOCAL mainnet fork. Sends nothing to the real chain.
//
//   FORK_URL=https://rpc.ankr.com/electroneum npx hardhat run scripts/forkTestArgusV3Route.js
//
// Steps (same order as the real rollout): impersonate the owner, pause, deploy the new implementation,
// upgradeToAndCall, check state survived, set the V3 router + CORE->WETN->CLUB route, unpause, then
// impersonate the operator and split the real CORE escrow through the real ElectroSwap routers.
const { ethers, network } = require("hardhat");

const PROXY = "0x2aBF7AB10c83b8fB77Ce0c69bf56a6C2e6ef7781";
const WETN = "0x138DAFbDA0CCB3d8E39C19edb0510Fc31b7C1c77";
const V3_ROUTER = "0x5A3AB7e9f405250B36e7e0a4654c1052EADC1F07"; // ElectroSwap SwapRouter02
const V3_QUOTER = "0xba3CAfCc197E71b9d114E515E75c037dA09A6312"; // ElectroSwap QuoterV2
const CLUB_FEE = 3000; // CLUB/WETN pool 0x86566c3c78424e3c3c2aDb274FAB551B7262E0ca
const SAFETY_MARGIN = ethers.parseEther("10"); // same as ARGUS_V2_SWEEP_SAFETY_MARGIN_ETN default
const DEAD = "0x000000000000000000000000000000000000dEaD";
const fmt = (v) => ethers.formatEther(v);

async function impersonate(addr) {
  await network.provider.request({ method: "hardhat_impersonateAccount", params: [addr] });
  await network.provider.send("hardhat_setBalance", [addr, ethers.toBeHex(ethers.parseEther("100"))]);
  return ethers.getSigner(addr);
}

async function main() {
  if (!process.env.FORK_URL) throw new Error("Set FORK_URL to a mainnet RPC");
  // Calls at the fork block itself count as "historical" for an unknown chain; run on a local block.
  await network.provider.send("hardhat_mine", ["0x1"]);
  let argus = await ethers.getContractAt("ArgusV2", PROXY);

  const ownerAddr = await argus.owner();
  const operatorAddr = await argus.operator();
  const core = await argus.coreToken();
  const club = await argus.burnTokenList(1);
  const v2Router = await argus.swapRouter();
  const escrowBefore = await argus.escrowed(core);
  const splitDest = await argus.splitDestination();
  console.log({ ownerAddr, operatorAddr, core, club, v2Router, escrow: fmt(escrowBefore) });

  const coreT = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", core);
  const clubT = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", club);
  const wetnT = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", WETN);
  const supplyBefore = await coreT.totalSupply();
  const deadBefore = await clubT.balanceOf(DEAD);
  const devBefore = await coreT.balanceOf(splitDest);

  const owner = await impersonate(ownerAddr);
  await (await argus.connect(owner).setPaused(true)).wait();
  const impl = await (await ethers.getContractFactory("ArgusV2")).deploy();
  await (await argus.connect(owner).upgradeToAndCall(await impl.getAddress(), "0x")).wait();
  argus = await ethers.getContractAt("ArgusV2", PROXY);

  if ((await argus.escrowed(core)) !== escrowBefore) throw new Error("Escrow changed across upgrade");
  if ((await argus.operator()) !== operatorAddr || (await argus.owner()) !== ownerAddr) throw new Error("Roles changed");
  console.log("upgrade ok, escrow preserved:", fmt(await argus.escrowed(core)));

  await (await argus.connect(owner).setV3Router(V3_ROUTER)).wait();
  await (await argus.connect(owner).setV3Route(core, club, [core, WETN], CLUB_FEE)).wait();
  await (await argus.connect(owner).setPaused(false)).wait();
  console.log("route:", await argus.getSwapRoute(core, club));

  // Quote the CLUB slice the way the backend will: V2 getAmountsOut for the prefix, QuoterV2 for the hop.
  const amount = escrowBefore - SAFETY_MARGIN;
  const devAmount = (amount * (await argus.devShareBps())) / 10000n;
  const pool = amount - devAmount;
  const coreSlice = (pool * (await argus.burnTokens(core)).bps) / 10000n;
  const clubSlice = pool - coreSlice;
  const v2 = new ethers.Contract(v2Router, ["function getAmountsOut(uint256,address[]) view returns (uint256[])"], ethers.provider);
  const wetnQuoted = (await v2.getAmountsOut(clubSlice, [core, WETN]))[1];
  const quoter = new ethers.Contract(
    V3_QUOTER,
    ["function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256,uint160,uint32,uint256)"],
    ethers.provider,
  );
  const [clubQuoted] = await quoter.quoteExactInputSingle.staticCall({
    tokenIn: WETN, tokenOut: club, amountIn: wetnQuoted, fee: CLUB_FEE, sqrtPriceLimitX96: 0,
  });
  console.log({ amount: fmt(amount), clubSlice: fmt(clubSlice), wetnQuoted: fmt(wetnQuoted), clubQuoted: fmt(clubQuoted) });

  const operator = await impersonate(operatorAddr);
  const block = await ethers.provider.getBlock("latest");
  const tx = await argus.connect(operator).executeSplitForPeriod(core, amount, [1, 1], block.timestamp + 600);
  const rcpt = await tx.wait();
  for (const log of rcpt.logs) {
    try {
      const ev = argus.interface.parseLog(log);
      if (ev) console.log("event", ev.name, ev.args.map((a) => (typeof a === "bigint" ? fmt(a) : a)).join(" "));
    } catch {}
  }

  const clubToDead = (await clubT.balanceOf(DEAD)) - deadBefore;
  console.log({
    gasUsed: rcpt.gasUsed.toString(),
    devReceivedCore: fmt((await coreT.balanceOf(splitDest)) - devBefore),
    coreSupplyBurned: fmt(supplyBefore - (await coreT.totalSupply())),
    clubToDead: fmt(clubToDead),
    clubVsQuote: `${((Number(clubToDead) / Number(clubQuoted)) * 100).toFixed(2)}%`,
    pendingClub: fmt(await argus.pendingBurn(core, club)),
    escrowAfter: fmt(await argus.escrowed(core)),
    strandedWetn: fmt(await wetnT.balanceOf(PROXY)),
    strandedClub: fmt(await clubT.balanceOf(PROXY)),
    coreLeftInContract: fmt(await coreT.balanceOf(PROXY)),
  });
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
