// Against REAL ElectroSwap pools, on a local fork of Electroneum mainnet. Skipped unless FORK_URL is set:
//   FORK_URL=https://rpc.ankr.com/electroneum npx hardhat test tests/arb/ZephyrosFlashArb.fork.test.js
// Proves the callback names (electroSwapV3SwapCallback / uniswapV2Call), the V2 fee and the token
// ordering on the live contracts: it opens a gap by dumping BOLT into the V2 pair, then closes it.
const { expect } = require("chai");
const { ethers } = require("hardhat");

const WETN = "0x138DAFbDA0CCB3d8E39C19edb0510Fc31b7C1c77";
const BOLT = "0x043fAa1b5C5FC9a7dc35171f290c29ECDE0cCff1";
const DYNO = "0xEe432C220273e4F949007B4c1946562826Efa055";
const V3_BOLT_WETN = "0x2Df6c494B5e96b781b5cB410C4889D4f079bad30"; // fee 3000
const V3_BOLT_DYNO = "0x32ECfC060373e3379A86538A5017b4D89A5A75c1";
const V3_WETN_DYNO = "0x806559d60869359CD4Eb4FfD94Ad8F9b668D919C";
const V2_BOLT_WETN = "0x4D2b867FCa568B5DC6367646811FaA4ED3C0520F";
const V3 = 0;
const V2 = 1;
const hop = (pool, tokenIn, tokenOut, kind) => ({ pool, tokenIn, tokenOut, kind, v2FeeBps: kind === V2 ? 30 : 0 });
const E = (n) => ethers.parseEther(String(n));

(process.env.FORK_URL ? describe : describe.skip)("ZephyrosFlashArb on a mainnet fork", function () {
  this.timeout(600000);

  it("closes a real V2/V3 BOLT gap (quote == execution) and quotes a real triangle", async function () {
    const [owner, executor, recipient] = await ethers.getSigners();
    const arb = await (await ethers.getContractFactory("ZephyrosFlashArb")).deploy(WETN, owner.address, executor.address, recipient.address);

    const v3First = [hop(V3_BOLT_WETN, WETN, BOLT, V3), hop(V2_BOLT_WETN, BOLT, WETN, V2)];
    const v2First = [hop(V2_BOLT_WETN, WETN, BOLT, V2), hop(V3_BOLT_WETN, BOLT, WETN, V3)];
    const tri = [hop(V2_BOLT_WETN, WETN, BOLT, V2), hop(V3_BOLT_DYNO, BOLT, DYNO, V3), hop(V3_WETN_DYNO, DYNO, WETN, V3)];

    const sizes = [100, 1000, 5000, 20000, 50000].map(E);
    const show = async (label) => {
      const [p] = await arb.quoteBatch.staticCall([v3First, v2First, tri], [sizes, sizes, sizes]);
      console.log(`      ${label}: V3->V2 [${p[0].map((x) => ethers.formatEther(x).slice(0, 8))}] V2->V3 [${p[1].map((x) => ethers.formatEther(x).slice(0, 8))}] tri [${p[2].map((x) => ethers.formatEther(x).slice(0, 8))}]`);
      return p;
    };
    await show("as forked");

    // Open a gap: WETN -> BOLT through the V2 pair by hand (makes BOLT dear on V2... and cheap WETN there),
    // i.e. a whale buying BOLT on V2. Then BOLT is cheaper on V3 than on V2: WETN -> BOLT (V2) is now bad,
    // and the arb is WETN -> BOLT on V3 -> WETN on V2.
    const weth = await ethers.getContractAt(["function deposit() payable", "function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], WETN);
    const pair = await ethers.getContractAt(["function getReserves() view returns (uint112,uint112,uint32)", "function swap(uint256,uint256,address,bytes)"], V2_BOLT_WETN);
    const whale = (await ethers.getSigners())[5];
    await ethers.provider.send("hardhat_setBalance", [whale.address, ethers.toBeHex(E(10000000))]);
    const dump = E(150000);
    await weth.connect(whale).deposit({ value: dump });
    await weth.connect(whale).transfer(V2_BOLT_WETN, dump);
    const [r0, r1] = await pair.getReserves(); // token0 = BOLT, token1 = WETN
    const boltOut = (dump * 997n * r0) / (r1 * 1000n + dump * 997n);
    await pair.connect(whale).swap(boltOut, 0, whale.address, "0x");

    const p = await show("after a 150k ETN buy of BOLT on V2");
    const best = p[0].reduce((bi, x, i) => (x > p[0][bi] ? i : bi), 0);
    expect(p[0][best]).to.be.gt(0n);

    const hash = await arb.stateHashOf(v3First);
    const before = await ethers.provider.getBalance(recipient.address);
    const tx = await arb.connect(executor).execute(v3First, sizes[best], 0, (await ethers.provider.getBlockNumber()) + 5, hash);
    const rc = await tx.wait();
    const gained = (await ethers.provider.getBalance(recipient.address)) - before;
    console.log(`      executed ${ethers.formatEther(sizes[best])} ETN: +${ethers.formatEther(gained)} ETN, gas used ${rc.gasUsed}`);
    expect(gained).to.equal(p[0][best]);
    expect(await weth.balanceOf(await arb.getAddress())).to.equal(0n);

    await show("after our arb");
  });
});
