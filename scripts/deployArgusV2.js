// Deploys ArgusV2 (UUPS proxy) and applies the agreed configuration, then verifies on the explorer.
//
//   npx hardhat run scripts/deployArgusV2.js --network electroneumTestnet
//   npx hardhat run scripts/deployArgusV2.js --network electroneumMainnet
//
// Testnet deploys mock CORE, CLUB, WETH and router. Mainnet uses the real addresses below.
// The deployer deploys and configures, then hands ownership to CONFIG.owner as the last step.

const { ethers, upgrades, network, run } = require("hardhat");

const ZERO = ethers.ZeroAddress;

const CONFIG = {
  owner: "0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099",
  operator: "0xa48Bc549a329EEd01E491C7CD950857A8ae56E73",
  splitDestination: "0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099",
  coreDiscountBps: 2000,
  nativePrices: {
    monthly: ethers.parseEther("2500"),
    annual: ethers.parseEther("15000"),
    pnl: ethers.parseEther("10000"),
  },
  // 1 ETN = 0.15267 CORE
  coreRatio: { num: 15267n, den: 100000n },
  // Burn registry: CORE is burned via burn(), CLUB is sent to the dead address. 50/50 by bps.
  burnBps: [5000, 5000],
  burnMethods: [0, 1], // 0 = BURN_FUNCTION, 1 = DEAD_ADDRESS
};

const MAINNET_ADDRESSES = {
  core: "0x309B916b3A90cb3E071697Ea9680e9217A30066f",
  router: "0x072D4706f9A383D5608BD14B09b41683cb95fFd7",
  club: "0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131",
};

const toCore = (etn) => (etn * CONFIG.coreRatio.num) / CONFIG.coreRatio.den;

async function deployTestnetMocks(deployer) {
  const CoreFactory = await ethers.getContractFactory("MockCoreToken");
  const ERC20Factory = await ethers.getContractFactory("MockERC20");
  const core = await CoreFactory.deploy();
  const weth = await ERC20Factory.deploy("WETH", "WETH");
  const club = await ERC20Factory.deploy("CLUB", "CLUB");
  const router = await (await ethers.getContractFactory("MockUniswapV2Router")).deploy(await weth.getAddress(), 2);

  // The mock router pays out from its own balance, so pre-fund it.
  await (await core.mint(await router.getAddress(), ethers.parseEther("1000000"))).wait();
  await (await club.mint(await router.getAddress(), ethers.parseEther("1000000"))).wait();

  return {
    core: await core.getAddress(),
    club: await club.getAddress(),
    router: await router.getAddress(),
  };
}

async function tryVerify(label, address, constructorArguments = [], contract) {
  try {
    await run("verify:verify", { address, constructorArguments, ...(contract ? { contract } : {}) });
    console.log(`Verified ${label}: ${address}`);
  } catch (err) {
    console.log(`Verification of ${label} failed (${address}): ${err.message}`);
  }
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const useMocks = network.name !== "electroneumMainnet";
  console.log(`Network: ${network.name}${useMocks ? " (mock CORE/CLUB/WETH/router)" : ""}`);
  console.log(`Deployer: ${deployer.address}`);

  const addresses = useMocks ? await deployTestnetMocks(deployer) : MAINNET_ADDRESSES;
  const router = await ethers.getContractAt("IUniswapV2Router02Lite", addresses.router);
  const weth = await router.WETH();

  // The deployer is the initial owner so it can configure. Ownership moves to CONFIG.owner at the end.
  const initArgs = [deployer.address, CONFIG.operator, CONFIG.splitDestination];
  const ArgusV2 = await ethers.getContractFactory("ArgusV2");
  const argus = await upgrades.deployProxy(ArgusV2, initArgs, { kind: "uups", initializer: "initialize" });
  await argus.waitForDeployment();
  const proxy = await argus.getAddress();
  const impl = await upgrades.erc1967.getImplementationAddress(proxy);
  console.log(`Proxy: ${proxy}`);
  console.log(`Implementation: ${impl}`);

  const { core, club, router: routerAddr } = addresses;
  const steps = [
    () => argus.setSwapRouter(routerAddr),
    () => argus.setCoreToken(core),
    () => argus.setCoreDiscountBps(CONFIG.coreDiscountBps),
    () => argus.setPayToken(ZERO, true, CONFIG.nativePrices.monthly, CONFIG.nativePrices.annual, CONFIG.nativePrices.pnl),
    () => argus.setPayToken(core, true, toCore(CONFIG.nativePrices.monthly), toCore(CONFIG.nativePrices.annual), toCore(CONFIG.nativePrices.pnl)),
    () => argus.setBurnTokens([core, club], CONFIG.burnBps, CONFIG.burnMethods),
    () => argus.setSwapPath(ZERO, core, [weth, core]),
    () => argus.setSwapPath(ZERO, club, [weth, club]),
    () => argus.setSwapPath(core, club, [core, club]),
  ];
  for (const step of steps) {
    await (await step()).wait();
  }
  console.log("Configuration applied.");

  if (deployer.address.toLowerCase() !== CONFIG.owner.toLowerCase()) {
    await (await argus.transferOwnership(CONFIG.owner)).wait();
    console.log(`Ownership transferred to ${CONFIG.owner}.`);
  }

  await tryVerify("implementation", impl);
  const proxyData = ArgusV2.interface.encodeFunctionData("initialize", initArgs);
  await tryVerify(
    "proxy",
    proxy,
    [impl, proxyData],
    "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy",
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
