const { expect } = require("chai");
const { ethers } = require("hardhat");

const E = (n) => ethers.parseEther(String(n));
const DEAD = "0x000000000000000000000000000000000000dEaD";
const ZERO = ethers.ZeroAddress;
const Outcome = { Win: 0, Tie: 1, Refund: 2, Forfeit: 3 };
const Status = { None: 0, Open: 1, Joined: 2, Settled: 3, Cancelled: 4 };
const abi = ethers.AbiCoder.defaultAbiCoder();

async function deployFixture() {
  const [owner, resolver, marketing, spare, alice, bob, carol, backend, dave] = await ethers.getSigners();

  const Game = await ethers.getContractFactory("CoreClashGameV2");
  const game = await Game.deploy(owner.address, resolver.address, marketing.address);

  const core = await (await ethers.getContractFactory("CCMockZeroBurnToken")).deploy();
  const other = await (await ethers.getContractFactory("MockERC20")).deploy("Other", "OTH");
  const feeTok = await (await ethers.getContractFactory("CCMockFeeToken")).deploy();
  const NFT = await ethers.getContractFactory("CCMockNFT");
  const kin = await NFT.deploy();
  const scions = await NFT.deploy();
  const stray = await NFT.deploy(); // not an allowed collection

  await game.configureToken(core, true, true, E(1), E(10));
  await game.configureToken(other, true, false, E(1), E(10));
  await game.configureToken(feeTok, true, false, E(1), E(10));
  await game.setCollection(kin, true);
  await game.setCollection(scions, true);
  await game.setFeeBps(400); // the deploy script's value: 4%, half marketing, half burn

  for (const p of [alice, bob, carol, dave]) {
    for (const t of [core, other, feeTok]) {
      await t.mint(p.address, E(10000));
      await t.connect(p).approve(game, ethers.MaxUint256);
    }
  }
  // alice: kin 1,2,3 — bob: kin 11,12 + scions 13 — carol: kin 21,22,23
  for (const id of [1, 2, 3]) await kin.mint(alice.address, id);
  for (const id of [11, 12]) await kin.mint(bob.address, id);
  await scions.mint(bob.address, 13);
  for (const id of [21, 22, 23]) await kin.mint(carol.address, id);
  for (const id of [31, 32, 33]) await kin.mint(dave.address, id);
  await stray.mint(bob.address, 99);

  const aliceTeam = { contracts: [kin.target, kin.target, kin.target], ids: [1n, 2n, 3n] };
  const bobTeam = { contracts: [kin.target, kin.target, scions.target], ids: [11n, 12n, 13n] };
  const carolTeam = { contracts: [kin.target, kin.target, kin.target], ids: [21n, 22n, 23n] };
  const daveTeam = { contracts: [kin.target, kin.target, kin.target], ids: [31n, 32n, 33n] };

  return { game, owner, resolver, marketing, spare, alice, bob, carol, backend, dave, daveTeam, core, other, feeTok, kin, scions, stray, aliceTeam, bobTeam, carolTeam };
}

async function commitFor(game, player, salt, t) {
  const { chainId } = await ethers.provider.getNetwork();
  const local = ethers.keccak256(
    abi.encode(
      ["uint256", "address", "address", "uint256", "address[3]", "uint256[3]"],
      [chainId, game.target, player.address, salt, t.contracts, t.ids]
    )
  );
  expect(await game.computeCommit(player.address, salt, t.contracts, t.ids)).to.equal(local);
  return local;
}

async function signResult(game, signer, gameId, winner) {
  const { chainId } = await ethers.provider.getNetwork();
  const g = await game.getGame(gameId);
  return signer.signTypedData(
    { name: "CoreClash", version: "2", chainId, verifyingContract: game.target },
    { Result: [
      { name: "gameId", type: "uint256" },
      { name: "winner", type: "address" },
      { name: "commit1", type: "bytes32" },
      { name: "team2Hash", type: "bytes32" },
    ] },
    { gameId, winner, commit1: g.commit1, team2Hash: g.team2Hash }
  );
}

const SALT = 123456789n;

// alice creates (hidden team), bob joins (open team). Returns gameId.
async function createAndJoin(f, { stake = E(100), token = f.core, salt = SALT } = {}) {
  const { game, alice, bob, aliceTeam, bobTeam } = f;
  const commit = await commitFor(game, alice, salt, aliceTeam);
  const id = await game.gamesLength();
  await game.connect(alice).createGame(token, stake, commit);
  await game.connect(bob).joinGame(id, bobTeam.contracts, bobTeam.ids);
  return id;
}

module.exports = { E, DEAD, ZERO, Outcome, Status, abi, deployFixture, commitFor, signResult, SALT, createAndJoin };
