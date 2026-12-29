const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const E = (n) => ethers.parseEther(String(n));
const DEAD = "0x000000000000000000000000000000000000dEaD";
const ZERO = ethers.ZeroAddress;
const Outcome = { Win: 0, Tie: 1, Refund: 2, Forfeit: 3 };
const Status = { None: 0, Open: 1, Joined: 2, Settled: 3, Cancelled: 4 };
const abi = ethers.AbiCoder.defaultAbiCoder();

async function deployFixture() {
  const [owner, resolver, team, host, alice, bob, carol, backend] = await ethers.getSigners();

  const Game = await ethers.getContractFactory("CoreClashGameV2");
  const game = await Game.deploy(owner.address, resolver.address, team.address, host.address);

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
  await game.setFeeBps(500);

  for (const p of [alice, bob, carol]) {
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
  await stray.mint(bob.address, 99);

  const aliceTeam = { contracts: [kin.target, kin.target, kin.target], ids: [1n, 2n, 3n] };
  const bobTeam = { contracts: [kin.target, kin.target, scions.target], ids: [11n, 12n, 13n] };
  const carolTeam = { contracts: [kin.target, kin.target, kin.target], ids: [21n, 22n, 23n] };

  return { game, owner, resolver, team, host, alice, bob, carol, backend, core, other, feeTok, kin, scions, stray, aliceTeam, bobTeam, carolTeam };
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

describe("CoreClashGameV2", function () {
  describe("happy path", function () {
    it("create -> join -> backend reveals -> anyone settles with signed result; fee split + burn", async function () {
      const f = await deployFixture();
      const { game, core, alice, bob, carol, backend, resolver, team, host, aliceTeam } = f;
      const id = await createAndJoin(f);

      expect((await game.getGame(id)).status).to.equal(Status.Joined);
      expect(await game.escrowed(core)).to.equal(E(200));

      // Backend (not alice) reveals alice's team — no salt handling for the player.
      await expect(game.connect(backend).revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids))
        .to.emit(game, "TeamRevealed").withArgs(id, alice.address, aliceTeam.contracts, aliceTeam.ids);

      const sig = await signResult(game, resolver, id, bob.address);
      const supplyBefore = await core.totalSupply();
      const bobBefore = await core.balanceOf(bob);

      // carol (an outsider) can submit it — the signature is the authority.
      await expect(game.connect(carol).settle(id, bob.address, sig))
        .to.emit(game, "GameSettled").withArgs(id, bob.address, Outcome.Win, E(200), E(10));

      // pot 200, fee 5% = 10 -> team 4, host 4, burn 2; winner 190
      expect(await core.balanceOf(bob) - bobBefore).to.equal(E(190));
      expect(await core.balanceOf(team)).to.equal(E(4));
      expect(await core.balanceOf(host)).to.equal(E(4));
      expect(supplyBefore - (await core.totalSupply())).to.equal(E(2));
      expect(await core.balanceOf(game)).to.equal(0);
      expect(await game.escrowed(core)).to.equal(0);
      expect((await game.getGame(id)).status).to.equal(Status.Settled);
    });

    it("tie splits the pot after fee", async function () {
      const f = await deployFixture();
      const { game, core, alice, bob, resolver, aliceTeam } = f;
      const id = await createAndJoin(f);
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      const a0 = await core.balanceOf(alice), b0 = await core.balanceOf(bob);
      await expect(game.settle(id, ZERO, await signResult(game, resolver, id, ZERO)))
        .to.emit(game, "GameSettled").withArgs(id, ZERO, Outcome.Tie, E(200), E(10));
      expect(await core.balanceOf(alice) - a0).to.equal(E(95));
      expect(await core.balanceOf(bob) - b0).to.equal(E(95));
    });

    it("burns to DEAD for tokens that reject transfer(address(0))", async function () {
      const f = await deployFixture();
      const { game, other, bob, resolver, aliceTeam } = f;
      const id = await createAndJoin(f, { token: other });
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      await game.settle(id, bob.address, await signResult(game, resolver, id, bob.address));
      expect(await other.balanceOf(DEAD)).to.equal(E(2));
    });

    it("no fee below the token's feeMinPot", async function () {
      const f = await deployFixture();
      const { game, core, bob, resolver, aliceTeam } = f;
      const id = await createAndJoin(f, { stake: E(4) }); // pot 8 < 10
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      const b0 = await core.balanceOf(bob);
      await game.settle(id, bob.address, await signResult(game, resolver, id, bob.address));
      expect(await core.balanceOf(bob) - b0).to.equal(E(8));
    });
  });

  describe("V1 exploits are closed", function () {
    it("21 Dec drain: an unjoined game cannot be revealed, settled or timed out for 2x stake", async function () {
      const f = await deployFixture();
      const { game, core, alice, carol, resolver, aliceTeam, carolTeam } = f;
      // Other players' stakes sitting in the contract.
      await game.connect(carol).createGame(core, E(500), await commitFor(game, carol, 1n, carolTeam));
      const id = await game.gamesLength();
      await game.connect(alice).createGame(core, E(100), await commitFor(game, alice, SALT, aliceTeam));

      await expect(game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids)).to.be.revertedWithCustomError(game, "BadStatus");
      await time.increase(30 * 86400);
      await expect(game.claimTimeout(id)).to.be.revertedWithCustomError(game, "BadStatus");
      await expect(game.settle(id, alice.address, await signResult(game, resolver, id, alice.address)))
        .to.be.revertedWithCustomError(game, "BadStatus");

      // Only her own stake comes back, and carol's stake stays escrowed.
      const a0 = await core.balanceOf(alice);
      await game.connect(alice).cancelUnjoinedGame(id);
      expect(await core.balanceOf(alice) - a0).to.equal(E(100));
      expect(await core.balanceOf(game)).to.equal(E(500));
      expect(await game.escrowed(core)).to.equal(E(500));
    });

    it("nobody can settle a revealed game as a tie (or anything) without the resolver's signature", async function () {
      const f = await deployFixture();
      const { game, alice, bob, aliceTeam } = f;
      const id = await createAndJoin(f);
      await expect(game.connect(alice).settle(id, ZERO, "0x")).to.be.reverted;
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      // bob signing his own "result"
      await expect(game.connect(bob).settle(id, ZERO, await signResult(game, bob, id, ZERO)))
        .to.be.revertedWithCustomError(game, "BadSignature");
      await expect(game.connect(bob).settle(id, bob.address, await signResult(game, bob, id, bob.address)))
        .to.be.revertedWithCustomError(game, "BadSignature");
    });

    it("result can't be submitted before player 1's team is revealed", async function () {
      const f = await deployFixture();
      const { game, bob, resolver } = f;
      const id = await createAndJoin(f);
      await expect(game.settle(id, bob.address, await signResult(game, resolver, id, bob.address)))
        .to.be.revertedWithCustomError(game, "NotRevealed");
    });

    it("a signed result is bound to its winner and its game (no tampering, no replay)", async function () {
      const f = await deployFixture();
      const { game, alice, bob, resolver, aliceTeam } = f;
      const id0 = await createAndJoin(f);
      const id1 = await createAndJoin(f, { salt: 777n });
      await game.revealTeam1(id0, SALT, aliceTeam.contracts, aliceTeam.ids);
      await game.revealTeam1(id1, 777n, aliceTeam.contracts, aliceTeam.ids);
      const sigBob0 = await signResult(game, resolver, id0, bob.address);
      await expect(game.settle(id0, alice.address, sigBob0)).to.be.revertedWithCustomError(game, "BadSignature");
      await expect(game.settle(id1, bob.address, sigBob0)).to.be.revertedWithCustomError(game, "BadSignature");
      await game.settle(id0, bob.address, sigBob0);
      await expect(game.settle(id0, bob.address, sigBob0)).to.be.revertedWithCustomError(game, "BadStatus");
    });

    it("winner must be one of the two players or a tie", async function () {
      const f = await deployFixture();
      const { game, carol, resolver, aliceTeam } = f;
      const id = await createAndJoin(f);
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      await expect(game.settle(id, carol.address, await signResult(game, resolver, id, carol.address)))
        .to.be.revertedWithCustomError(game, "BadWinner");
    });

    it("player 1 can't swap teams after seeing player 2's open team", async function () {
      const f = await deployFixture();
      const { game, alice, kin, aliceTeam } = f;
      const id = await createAndJoin(f);
      await kin.mint(alice.address, 50);
      const swapped = { contracts: aliceTeam.contracts, ids: [1n, 2n, 50n] };
      await expect(game.revealTeam1(id, SALT, swapped.contracts, swapped.ids)).to.be.revertedWithCustomError(game, "BadReveal");
      expect(game.interface.getFunction("submitCommit")).to.equal(null);
    });

    it("a copied commit is useless to anyone else (commit binds player 1's address)", async function () {
      const f = await deployFixture();
      const { game, core, alice, carol, bob, bobTeam, aliceTeam } = f;
      const aliceCommit = await commitFor(game, alice, SALT, aliceTeam);
      const id = await game.gamesLength();
      await game.connect(carol).createGame(core, E(100), aliceCommit);
      await game.connect(bob).joinGame(id, bobTeam.contracts, bobTeam.ids);
      await expect(game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids)).to.be.revertedWithCustomError(game, "BadReveal");
    });

    it("player 1 must still own the committed NFTs at reveal", async function () {
      const f = await deployFixture();
      const { game, alice, carol, kin, aliceTeam } = f;
      const id = await createAndJoin(f);
      await kin.connect(alice).transferFrom(alice.address, carol.address, 2);
      await expect(game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids)).to.be.revertedWithCustomError(game, "NotNftOwner");
    });

    it("can't join a cancelled game, your own game, or a game twice", async function () {
      const f = await deployFixture();
      const { game, core, alice, bob, carol, aliceTeam, bobTeam, carolTeam } = f;
      const commit = await commitFor(game, alice, SALT, aliceTeam);
      await game.connect(alice).createGame(core, E(100), commit);
      await expect(game.connect(alice).joinGame(0, aliceTeam.contracts, aliceTeam.ids)).to.be.revertedWithCustomError(game, "CannotJoinOwnGame");
      await game.connect(alice).cancelUnjoinedGame(0);
      await expect(game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids)).to.be.revertedWithCustomError(game, "BadStatus");

      await game.connect(alice).createGame(core, E(100), commit);
      await game.connect(bob).joinGame(1, bobTeam.contracts, bobTeam.ids);
      await expect(game.connect(carol).joinGame(1, carolTeam.contracts, carolTeam.ids)).to.be.revertedWithCustomError(game, "BadStatus");
      await expect(game.connect(alice).cancelUnjoinedGame(1)).to.be.revertedWithCustomError(game, "BadStatus");
    });
  });

  describe("team checks on join", function () {
    it("rejects NFTs not owned, disallowed collections and duplicates", async function () {
      const f = await deployFixture();
      const { game, core, alice, bob, kin, stray, aliceTeam } = f;
      await game.connect(alice).createGame(core, E(100), await commitFor(game, alice, SALT, aliceTeam));
      await expect(game.connect(bob).joinGame(0, [kin, kin, kin], [11, 12, 1])).to.be.revertedWithCustomError(game, "NotNftOwner");
      await expect(game.connect(bob).joinGame(0, [kin, kin, stray], [11, 12, 99])).to.be.revertedWithCustomError(game, "CollectionNotAllowed");
      await expect(game.connect(bob).joinGame(0, [kin, kin, kin], [11, 12, 11])).to.be.revertedWithCustomError(game, "DuplicateNft");
    });

    it("player 2's team is recorded on-chain at join", async function () {
      const f = await deployFixture();
      const { game, core, alice, bob, aliceTeam, bobTeam } = f;
      await game.connect(alice).createGame(core, E(100), await commitFor(game, alice, SALT, aliceTeam));
      await expect(game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids)).to.emit(game, "GameJoined");
      expect((await game.getGame(0)).team2Hash).to.equal(await game.teamHash(bobTeam.contracts, bobTeam.ids));
    });
  });

  describe("timeouts — nothing gets stuck", function () {
    it("player 1 never revealed: player 2 wins by forfeit after the deadline", async function () {
      const f = await deployFixture();
      const { game, core, bob, carol, aliceTeam } = f;
      const id = await createAndJoin(f);
      await expect(game.claimTimeout(id)).to.be.revertedWithCustomError(game, "TooEarly");
      await time.increase(48 * 3600 + 1);
      await expect(game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids)).to.be.revertedWithCustomError(game, "RevealClosed");
      const b0 = await core.balanceOf(bob);
      await expect(game.connect(carol).claimTimeout(id))
        .to.emit(game, "GameSettled").withArgs(id, bob.address, Outcome.Forfeit, E(200), E(10));
      expect(await core.balanceOf(bob) - b0).to.equal(E(190));
    });

    it("revealed but the resolver never signs: both refunded after deadline + grace, no fee", async function () {
      const f = await deployFixture();
      const { game, core, alice, bob, aliceTeam } = f;
      const id = await createAndJoin(f);
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      await time.increase(48 * 3600 + 1);
      await expect(game.claimTimeout(id)).to.be.revertedWithCustomError(game, "TooEarly");
      await time.increase(7 * 86400);
      const a0 = await core.balanceOf(alice), b0 = await core.balanceOf(bob);
      await expect(game.claimTimeout(id)).to.emit(game, "GameSettled").withArgs(id, ZERO, Outcome.Refund, E(200), 0);
      expect(await core.balanceOf(alice) - a0).to.equal(E(100));
      expect(await core.balanceOf(bob) - b0).to.equal(E(100));
    });

    it("the resolver can still settle during the grace period", async function () {
      const f = await deployFixture();
      const { game, alice, resolver, aliceTeam } = f;
      const id = await createAndJoin(f);
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      await time.increase(5 * 86400);
      await game.settle(id, alice.address, await signResult(game, resolver, id, alice.address));
      expect((await game.getGame(id)).status).to.equal(Status.Settled);
    });

    it("owner can force-cancel an unjoined game (refund to player 1 only)", async function () {
      const f = await deployFixture();
      const { game, core, alice, carol, aliceTeam } = f;
      await game.connect(alice).createGame(core, E(100), await commitFor(game, alice, SALT, aliceTeam));
      await expect(game.connect(carol).forceCancelUnjoinedGame(0)).to.be.revertedWithCustomError(game, "OwnableUnauthorizedAccount");
      await expect(game.connect(carol).cancelUnjoinedGame(0)).to.be.revertedWithCustomError(game, "NotPlayer1");
      const a0 = await core.balanceOf(alice);
      await game.forceCancelUnjoinedGame(0);
      expect(await core.balanceOf(alice) - a0).to.equal(E(100));
    });
  });

  describe("admin limits", function () {
    it("fee and reveal window are snapshotted per game", async function () {
      const f = await deployFixture();
      const { game, core, bob, resolver, aliceTeam } = f;
      const id = await createAndJoin(f);
      await game.setFeeBps(1000);
      await game.setRevealWindow(3600);
      expect((await game.getGame(id)).feeBps).to.equal(500);
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      const b0 = await core.balanceOf(bob);
      await game.settle(id, bob.address, await signResult(game, resolver, id, bob.address));
      expect(await core.balanceOf(bob) - b0).to.equal(E(190));
    });

    it("bounds: fee <= 10%, reveal window 1h..7d, no zero addresses", async function () {
      const f = await deployFixture();
      const { game } = f;
      await expect(game.setFeeBps(1001)).to.be.revertedWithCustomError(game, "FeeTooHigh");
      await expect(game.setRevealWindow(3599)).to.be.revertedWithCustomError(game, "BadRevealWindow");
      await expect(game.setRevealWindow(7 * 86400 + 1)).to.be.revertedWithCustomError(game, "BadRevealWindow");
      await expect(game.setResolver(ZERO)).to.be.revertedWithCustomError(game, "ZeroAddress");
      await expect(game.setWallets(ZERO, ZERO)).to.be.revertedWithCustomError(game, "ZeroAddress");
    });

    it("rotating the resolver invalidates the old key's signatures", async function () {
      const f = await deployFixture();
      const { game, bob, resolver, backend, aliceTeam } = f;
      const id = await createAndJoin(f);
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      const oldSig = await signResult(game, resolver, id, bob.address);
      await game.setResolver(backend.address);
      await expect(game.settle(id, bob.address, oldSig)).to.be.revertedWithCustomError(game, "BadSignature");
      await game.settle(id, bob.address, await signResult(game, backend, id, bob.address));
    });

    it("rescueExcess never touches escrowed stakes", async function () {
      const f = await deployFixture();
      const { game, core, owner, carol } = f;
      await createAndJoin(f);
      await expect(game.rescueExcess(core, owner.address)).to.be.revertedWithCustomError(game, "NothingToRescue");
      await core.connect(carol).transfer(game, E(7)); // sent by mistake
      await game.rescueExcess(core, owner.address);
      expect(await core.balanceOf(owner)).to.equal(E(7));
      expect(await core.balanceOf(game)).to.equal(E(200));
    });

    it("pause blocks new games only; reveal, settle and timeouts still work", async function () {
      const f = await deployFixture();
      const { game, core, alice, bob, carol, resolver, aliceTeam, carolTeam } = f;
      const id = await createAndJoin(f);
      await game.pause();
      await expect(game.connect(carol).createGame(core, E(10), await commitFor(game, carol, 1n, carolTeam)))
        .to.be.revertedWithCustomError(game, "EnforcedPause");
      await game.revealTeam1(id, SALT, aliceTeam.contracts, aliceTeam.ids);
      await game.settle(id, bob.address, await signResult(game, resolver, id, bob.address));
      await game.unpause();
      await game.connect(alice).createGame(core, E(10), await commitFor(game, alice, 5n, aliceTeam));
    });

    it("rejects disallowed tokens, stakes below minimum, empty commits and fee-on-transfer tokens", async function () {
      const f = await deployFixture();
      const { game, core, other, feeTok, alice, aliceTeam } = f;
      const c = await commitFor(game, alice, SALT, aliceTeam);
      await game.configureToken(other, false, false, 0, 0);
      await expect(game.connect(alice).createGame(other, E(10), c)).to.be.revertedWithCustomError(game, "TokenNotAllowed");
      await expect(game.connect(alice).createGame(core, E("0.5"), c)).to.be.revertedWithCustomError(game, "StakeTooLow");
      await expect(game.connect(alice).createGame(core, E(10), ethers.ZeroHash)).to.be.revertedWithCustomError(game, "EmptyCommit");
      await expect(game.connect(alice).createGame(feeTok, E(10), c)).to.be.revertedWithCustomError(game, "FeeOnTransferToken");
    });

    it("ownership is two-step and can't be renounced", async function () {
      const f = await deployFixture();
      const { game, owner, carol } = f;
      await expect(game.renounceOwnership()).to.be.reverted;
      await game.transferOwnership(carol.address);
      expect(await game.owner()).to.equal(owner.address);
      await game.connect(carol).acceptOwnership();
      expect(await game.owner()).to.equal(carol.address);
    });

    it("only the owner can configure", async function () {
      const f = await deployFixture();
      const { game, core, carol } = f;
      for (const call of [
        game.connect(carol).setFeeBps(0),
        game.connect(carol).setResolver(carol.address),
        game.connect(carol).configureToken(core, true, true, 0, 0),
        game.connect(carol).setCollection(core, true),
        game.connect(carol).pause(),
        game.connect(carol).rescueExcess(core, carol.address),
      ]) await expect(call).to.be.revertedWithCustomError(game, "OwnableUnauthorizedAccount");
    });
  });
});
