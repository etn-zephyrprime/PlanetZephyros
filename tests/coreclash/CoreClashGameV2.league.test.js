const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { E, ZERO, Outcome, Status, deployFixture, commitFor, signResult } = require("./helpers");

const ENTRY = E(1); // CORE entry
const CLUB_ENTRY = E(10); // the "other" mock stands in for CLUB (rejects transfer to address(0), like CLUB)
let saltCounter = 1000n;

async function leagueFixture() {
  const f = await deployFixture();
  await f.game.configureLeagueToken(f.core, true, ENTRY);
  await f.game.configureLeagueToken(f.other, true, CLUB_ENTRY);
  f.club = f.other;
  // Start each test at the beginning of a fresh league week so nothing straddles a boundary.
  const next = (await f.game.currentWeek()) + 1n;
  await time.increaseTo(await f.game.weekStart(next) + 60n);
  return f;
}

// p1 creates a league game, p2 joins, backend reveals, resolver result settles. winner: signer or null (tie).
async function battle(f, p1, t1, p2, t2, winner, token = f.core) {
  const { game, resolver } = f;
  const salt = saltCounter++;
  const id = await game.gamesLength();
  await game.connect(p1).createLeagueGame(token, await commitFor(game, p1, salt, t1));
  await game.connect(p2).joinGame(id, t2.contracts, t2.ids);
  await game.revealTeam1(id, salt, t1.contracts, t1.ids);
  const w = winner ? winner.address : ZERO;
  await game.settle(id, w, await signResult(game, resolver, id, w));
  return id;
}

async function endWeek(f) {
  const next = (await f.game.currentWeek()) + 1n;
  await time.increaseTo(await f.game.weekStart(next) + 1n);
}

describe("CoreClashGameV2 — weekly league", function () {
  it("weeks start Monday 00:00 UTC", async function () {
    const { game } = await leagueFixture();
    const start = Number(await game.weekStart(await game.currentWeek()));
    const d = new Date(start * 1000);
    expect(d.getUTCDay()).to.equal(1);
    expect(d.getUTCHours() + d.getUTCMinutes() + d.getUTCSeconds()).to.equal(0);
  });

  it("entries build the pot; battles pay nobody directly", async function () {
    const f = await leagueFixture();
    const { game, core, alice, bob, aliceTeam, bobTeam } = f;
    const a0 = await core.balanceOf(alice), b0 = await core.balanceOf(bob);
    const id = await battle(f, alice, aliceTeam, bob, bobTeam, alice);
    expect(await core.balanceOf(alice)).to.equal(a0 - ENTRY);
    expect(await core.balanceOf(bob)).to.equal(b0 - ENTRY);
    expect(await game.weekPot(await game.currentWeek(), core)).to.equal(E(2));
    expect(await game.escrowed(core)).to.equal(E(2));
    expect((await game.getGame(id)).status).to.equal(Status.Settled);
  });

  it("top 3 by wins take 60/20/10, 5% burned, marketing 5%; claims pay out and release escrow", async function () {
    const f = await leagueFixture();
    const { game, core, alice, bob, carol, dave, marketing, aliceTeam, bobTeam, carolTeam, daveTeam } = f;
    // alice 3 wins, bob 2, carol 1, dave 0  (10 battles -> pot 20)
    await battle(f, alice, aliceTeam, bob, bobTeam, alice);
    await battle(f, alice, aliceTeam, carol, carolTeam, alice);
    await battle(f, alice, aliceTeam, dave, daveTeam, alice);
    await battle(f, bob, bobTeam, carol, carolTeam, bob);
    await battle(f, bob, bobTeam, dave, daveTeam, bob);
    await battle(f, carol, carolTeam, dave, daveTeam, carol);
    await battle(f, dave, daveTeam, carol, carolTeam, null); // tie: games++ only
    await battle(f, dave, daveTeam, bob, bobTeam, null);
    await battle(f, dave, daveTeam, alice, aliceTeam, null);
    await battle(f, carol, carolTeam, bob, bobTeam, null);
    const week = await game.currentWeek();

    await expect(game.finalizeWeek(week, 100)).to.be.revertedWithCustomError(game, "WeekNotOver");
    await endWeek(f);
    const supply0 = await core.totalSupply();
    await expect(game.finalizeWeek(week, 100)).to.emit(game, "WeekFinalized")
      .and.to.emit(game, "WeekPotPaid").withArgs(week, core.target, E(20), [E(12), E(4), E(2)], E(1), E(1), 0);
    expect(supply0 - (await core.totalSupply())).to.equal(E(1)); // 5% of 20 burned
    const [info] = await game.getWeek(week);
    expect(info.top).to.deep.equal([alice.address, bob.address, carol.address]);
    expect(await game.claimable(alice, core)).to.equal(E(12));
    expect(await game.claimable(bob, core)).to.equal(E(4));
    expect(await game.claimable(carol, core)).to.equal(E(2));
    expect(await game.claimable(marketing, core)).to.equal(E(1));
    await expect(game.finalizeWeek(week, 100)).to.be.revertedWithCustomError(game, "AlreadyFinalized");

    // Anyone can trigger a claim; the tokens go to the winner.
    const a0 = await core.balanceOf(alice);
    await game.connect(dave).claimPrize(alice.address, core);
    expect(await core.balanceOf(alice) - a0).to.equal(E(12));
    await expect(game.claimPrize(alice.address, core)).to.be.revertedWithCustomError(game, "NothingToClaim");
    await game.claimPrize(bob.address, core);
    await game.claimPrize(carol.address, core);
    await game.claimPrize(marketing.address, core);
    expect(await core.balanceOf(marketing)).to.equal(E(1));
    expect(await game.escrowed(core)).to.equal(0);
    expect(await core.balanceOf(game)).to.equal(0);
  });

  it("only 3 wins per opponent per week count (anti self-play farming); games still count", async function () {
    const f = await leagueFixture();
    const { game, alice, bob, aliceTeam, bobTeam } = f;
    for (let i = 0; i < 5; i++) await battle(f, alice, aliceTeam, bob, bobTeam, alice);
    const week = await game.currentWeek();
    const p = await game.playerWeek(week, alice);
    expect(p.wins).to.equal(3);
    expect(p.games).to.equal(5);
    expect(await game.countedWinsVs(week, alice, bob)).to.equal(3);
  });

  it("the per-opponent cap resets each week", async function () {
    const f = await leagueFixture();
    const { game, alice, bob, aliceTeam, bobTeam } = f;
    for (let i = 0; i < 3; i++) await battle(f, alice, aliceTeam, bob, bobTeam, alice);
    await endWeek(f);
    await battle(f, alice, aliceTeam, bob, bobTeam, alice);
    expect((await game.playerWeek(await game.currentWeek(), alice)).wins).to.equal(1);
  });

  it("tie-break: same wins -> fewer games ranks higher", async function () {
    const f = await leagueFixture();
    const { game, alice, bob, carol, dave, aliceTeam, bobTeam, carolTeam, daveTeam } = f;
    // bob: 2 wins in 3 games (gets his wins FIRST); alice: 2 wins in 2 games
    await battle(f, bob, bobTeam, carol, carolTeam, bob);
    await battle(f, bob, bobTeam, dave, daveTeam, bob);
    await battle(f, bob, bobTeam, carol, carolTeam, carol);
    await battle(f, alice, aliceTeam, carol, carolTeam, alice);
    await battle(f, alice, aliceTeam, dave, daveTeam, alice);
    const week = await game.currentWeek();
    await endWeek(f);
    await game.finalizeWeek(week, 100);
    const [info] = await game.getWeek(week);
    expect(info.top[0]).to.equal(alice.address);
    expect(info.top[1]).to.equal(bob.address);
  });

  it("tie-break: same wins and games -> earlier last win ranks higher", async function () {
    const f = await leagueFixture();
    const { game, alice, bob, carol, dave, aliceTeam, bobTeam, carolTeam, daveTeam } = f;
    // dave listed first but reaches 1 win last
    await battle(f, dave, daveTeam, carol, carolTeam, carol); // carol 1W/1G, dave 0W/1G
    await battle(f, alice, aliceTeam, bob, bobTeam, alice); // alice 1W/1G
    await battle(f, dave, daveTeam, bob, bobTeam, dave); // dave 1W/2G
    const week = await game.currentWeek();
    await endWeek(f);
    await game.finalizeWeek(week, 100);
    const [info] = await game.getWeek(week);
    expect(info.top).to.deep.equal([carol.address, alice.address, dave.address]);
  });

  it("finalizing in batches gives the same result", async function () {
    const f = await leagueFixture();
    const { game, alice, bob, carol, dave, aliceTeam, bobTeam, carolTeam, daveTeam } = f;
    await battle(f, carol, carolTeam, dave, daveTeam, dave);
    await battle(f, bob, bobTeam, carol, carolTeam, bob);
    await battle(f, alice, aliceTeam, bob, bobTeam, alice);
    await battle(f, alice, aliceTeam, carol, carolTeam, alice);
    await battle(f, bob, bobTeam, dave, daveTeam, bob);
    await battle(f, dave, daveTeam, alice, aliceTeam, dave);
    const week = await game.currentWeek();
    await endWeek(f);
    for (let i = 0; i < 3; i++) await game.finalizeWeek(week, 1);
    let [info, count] = await game.getWeek(week);
    expect(count).to.equal(4);
    expect(info.finalized).to.equal(false);
    await game.finalizeWeek(week, 1);
    [info] = await game.getWeek(week);
    expect(info.finalized).to.equal(true);
    // alice, bob and dave all finish 2W/3G; last wins land at battles 4, 5 and 6 respectively.
    expect(info.top).to.deep.equal([alice.address, bob.address, dave.address]);
  });

  it("unfilled places roll into the week being played", async function () {
    const f = await leagueFixture();
    const { game, core, alice, bob, marketing, aliceTeam, bobTeam } = f;
    await battle(f, alice, aliceTeam, bob, bobTeam, alice); // only one player with wins; pot 2
    const week = await game.currentWeek();
    await endWeek(f);
    await endWeek(f); // finalize late: two weeks on
    await game.finalizeWeek(week, 100);
    expect(await game.claimable(alice, core)).to.equal(E("1.2"));
    expect(await game.claimable(marketing, core)).to.equal(E("0.1"));
    expect(await game.weekPot(await game.currentWeek(), core)).to.equal(E("0.6"));
  });

  it("an empty week finalizes cleanly", async function () {
    const f = await leagueFixture();
    const { game } = f;
    const week = await game.currentWeek();
    await endWeek(f);
    await game.finalizeWeek(week, 100);
    expect((await game.getWeek(week))[0].finalized).to.equal(true);
  });

  it("results count toward the week they SETTLE in", async function () {
    const f = await leagueFixture();
    const { game, core, resolver, alice, bob, aliceTeam, bobTeam } = f;
    const week = await game.currentWeek();
    await game.connect(alice).createLeagueGame(f.core, await commitFor(game, alice, 1n, aliceTeam));
    await game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids);
    await game.revealTeam1(0, 1n, aliceTeam.contracts, aliceTeam.ids);
    await endWeek(f);
    await game.settle(0, alice.address, await signResult(game, resolver, 0, alice.address));
    expect(await game.weekPot(week, core)).to.equal(0);
    expect(await game.weekPot(week + 1n, core)).to.equal(E(2));
    expect((await game.playerWeek(week + 1n, alice)).wins).to.equal(1);
  });

  it("forfeit counts as a win for player 2", async function () {
    const f = await leagueFixture();
    const { game, alice, bob, aliceTeam, bobTeam } = f;
    await game.connect(alice).createLeagueGame(f.core, await commitFor(game, alice, 1n, aliceTeam));
    await game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids);
    await time.increase(48 * 3600 + 1);
    await expect(game.claimTimeout(0)).to.emit(game, "GameSettled").withArgs(0, bob.address, Outcome.Forfeit, E(2), 0);
    const week = await game.currentWeek();
    expect((await game.playerWeek(week, bob)).wins).to.equal(1);
    expect((await game.playerWeek(week, alice)).games).to.equal(1);
  });

  it("refund timeout and cancels return entries and add nothing to the pot", async function () {
    const f = await leagueFixture();
    const { game, core, alice, bob, aliceTeam, bobTeam } = f;
    const a0 = await core.balanceOf(alice), b0 = await core.balanceOf(bob);
    await game.connect(alice).createLeagueGame(f.core, await commitFor(game, alice, 1n, aliceTeam));
    await game.connect(alice).cancelUnjoinedGame(0);
    await game.connect(alice).createLeagueGame(f.core, await commitFor(game, alice, 2n, aliceTeam));
    await game.connect(bob).joinGame(1, bobTeam.contracts, bobTeam.ids);
    await game.revealTeam1(1, 2n, aliceTeam.contracts, aliceTeam.ids);
    await time.increase(48 * 3600 + 7 * 86400 + 2);
    await game.claimTimeout(1);
    expect(await core.balanceOf(alice)).to.equal(a0);
    expect(await core.balanceOf(bob)).to.equal(b0);
    expect(await game.escrowed(core)).to.equal(0);
  });

  it("one person can't field the same NFTs on both sides", async function () {
    const f = await leagueFixture();
    const { game, kin, alice, bob, aliceTeam } = f;
    // alice commits {1,2,3}, moves them to her 2nd wallet (bob) to join, then moves them back.
    await game.connect(alice).createLeagueGame(f.core, await commitFor(game, alice, 1n, aliceTeam));
    for (const id of [1, 2, 3]) await kin.connect(alice).transferFrom(alice.address, bob.address, id);
    await game.connect(bob).joinGame(0, aliceTeam.contracts, aliceTeam.ids);
    for (const id of [1, 2, 3]) await kin.connect(bob).transferFrom(bob.address, alice.address, id);
    await expect(game.revealTeam1(0, 1n, aliceTeam.contracts, aliceTeam.ids)).to.be.revertedWithCustomError(game, "SharedNft");
  });

  it("entry fee is snapshotted per game; 0 closes that token's league", async function () {
    const f = await leagueFixture();
    const { game, core, alice, bob, aliceTeam, bobTeam } = f;
    await game.connect(alice).createLeagueGame(f.core, await commitFor(game, alice, 1n, aliceTeam));
    await game.configureLeagueToken(core, true, E(5));
    const b0 = await core.balanceOf(bob);
    await game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids);
    expect(b0 - (await core.balanceOf(bob))).to.equal(ENTRY);
    await game.configureLeagueToken(core, false, ENTRY);
    await expect(game.connect(alice).createLeagueGame(f.core, await commitFor(game, alice, 2n, aliceTeam)))
      .to.be.revertedWithCustomError(game, "LeagueClosed");
    await expect(game.connect(alice).createLeagueGame(f.stray, await commitFor(game, alice, 3n, aliceTeam)))
      .to.be.revertedWithCustomError(game, "LeagueClosed");
  });

  it("the marketing wallet is set at deploy and changeable by the owner only", async function () {
    const { game, marketing, alice } = await deployFixture();
    expect(await game.marketingWallet()).to.equal(marketing.address);
    await expect(game.connect(alice).setMarketingWallet(alice.address)).to.be.reverted;
    await expect(game.setMarketingWallet(alice.address)).to.emit(game, "MarketingWalletUpdated").withArgs(alice.address);
    expect(await game.marketingWallet()).to.equal(alice.address);
  });

  it("rescueExcess can't touch pots or unclaimed prizes", async function () {
    const f = await leagueFixture();
    const { game, core, owner, alice, bob, aliceTeam, bobTeam } = f;
    await battle(f, alice, aliceTeam, bob, bobTeam, alice);
    await expect(game.rescueExcess(core, owner.address)).to.be.revertedWithCustomError(game, "NothingToRescue");
    const week = await game.currentWeek();
    await endWeek(f);
    await game.finalizeWeek(week, 100);
    await expect(game.rescueExcess(core, owner.address)).to.be.revertedWithCustomError(game, "NothingToRescue");
  });

  it("staked and league games coexist; league games take no platform fee", async function () {
    const f = await leagueFixture();
    const { game, core, marketing, alice, bob, resolver, aliceTeam, bobTeam } = f;
    await battle(f, alice, aliceTeam, bob, bobTeam, alice);
    expect(await core.balanceOf(marketing)).to.equal(0);
    await game.connect(alice).createGame(core, E(100), await commitFor(game, alice, 9n, aliceTeam));
    const id = (await game.gamesLength()) - 1n;
    await game.connect(bob).joinGame(id, bobTeam.contracts, bobTeam.ids);
    await game.revealTeam1(id, 9n, aliceTeam.contracts, aliceTeam.ids);
    await game.settle(id, bob.address, await signResult(game, resolver, id, bob.address));
    expect(await core.balanceOf(marketing)).to.equal(E(4)); // half of the 4% staked fee
    expect(await game.escrowed(core)).to.equal(E(2)); // only the league pot remains
  });

  describe("CORE + CLUB", function () {
    it("a battle is always one token: player 2 pays exactly player 1's token and amount", async function () {
      const f = await leagueFixture();
      const { game, core, club, alice, bob, aliceTeam, bobTeam } = f;
      const c0 = await core.balanceOf(bob), k0 = await club.balanceOf(bob);
      await game.connect(alice).createLeagueGame(club, await commitFor(game, alice, 1n, aliceTeam));
      await game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids);
      expect(await core.balanceOf(bob)).to.equal(c0);
      expect(k0 - (await club.balanceOf(bob))).to.equal(CLUB_ENTRY);
      // same for staked games
      await game.connect(alice).createGame(club, E(50), await commitFor(game, alice, 2n, aliceTeam));
      await game.connect(bob).joinGame(1, bobTeam.contracts, bobTeam.ids);
      expect(await core.balanceOf(bob)).to.equal(c0);
      expect(k0 - (await club.balanceOf(bob))).to.equal(CLUB_ENTRY + E(50));
    });

    it("each token has its own pot; one leaderboard; each place is paid its share of every pot", async function () {
      const f = await leagueFixture();
      const { game, core, club, alice, bob, carol, dave, marketing, aliceTeam, bobTeam, carolTeam, daveTeam } = f;
      // wins count the same whichever token the battle was in
      await battle(f, alice, aliceTeam, bob, bobTeam, alice, core);
      await battle(f, alice, aliceTeam, carol, carolTeam, alice, club);
      await battle(f, bob, bobTeam, dave, daveTeam, bob, club);
      await battle(f, carol, carolTeam, dave, daveTeam, carol, core);
      await battle(f, alice, aliceTeam, dave, daveTeam, alice, club);
      await battle(f, bob, bobTeam, carol, carolTeam, bob, core);
      // alice 3W, bob 2W, carol 1W, dave 0W. CORE pot = 3 battles * 2 = 6; CLUB pot = 3 * 20 = 60
      const week = await game.currentWeek();
      const [tokens, pots] = await game.weekPots(week);
      expect(tokens).to.deep.equal([core.target, club.target]);
      expect(pots).to.deep.equal([E(6), E(60)]);
      await endWeek(f);
      await game.finalizeWeek(week, 100);
      expect((await game.getWeek(week))[0].top).to.deep.equal([alice.address, bob.address, carol.address]);
      expect(await game.claimable(alice, core)).to.equal(E("3.6"));
      expect(await game.claimable(alice, club)).to.equal(E(36));
      expect(await game.claimable(bob, club)).to.equal(E(12));
      expect(await game.claimable(carol, club)).to.equal(E(6));
      expect(await game.claimable(marketing, club)).to.equal(E(3));
      expect(await club.balanceOf("0x000000000000000000000000000000000000dEaD")).to.equal(E(3)); // CLUB burns to DEAD
      const k0 = await club.balanceOf(alice);
      await game.claimPrize(alice.address, club);
      expect(await club.balanceOf(alice) - k0).to.equal(E(36));
    });

    it("the per-opponent cap counts across both tokens", async function () {
      const f = await leagueFixture();
      const { game, core, club, alice, bob, aliceTeam, bobTeam } = f;
      await battle(f, alice, aliceTeam, bob, bobTeam, alice, core);
      await battle(f, alice, aliceTeam, bob, bobTeam, alice, club);
      await battle(f, alice, aliceTeam, bob, bobTeam, alice, core);
      await battle(f, alice, aliceTeam, bob, bobTeam, alice, club);
      expect((await game.playerWeek(await game.currentWeek(), alice)).wins).to.equal(3);
    });

    it("unfilled places roll over per token", async function () {
      const f = await leagueFixture();
      const { game, core, club, alice, bob, aliceTeam, bobTeam } = f;
      await battle(f, alice, aliceTeam, bob, bobTeam, alice, club); // CLUB pot 20, CORE pot 0
      const week = await game.currentWeek();
      await endWeek(f);
      await game.finalizeWeek(week, 100);
      const now = await game.currentWeek();
      expect(await game.weekPot(now, club)).to.equal(E(6)); // 20% + 10%
      expect(await game.weekPot(now, core)).to.equal(0);
    });

    it("a closed league token's existing pot is still paid out", async function () {
      const f = await leagueFixture();
      const { game, club, alice, bob, aliceTeam, bobTeam } = f;
      await battle(f, alice, aliceTeam, bob, bobTeam, alice, club);
      await game.configureLeagueToken(club, false, CLUB_ENTRY);
      const week = await game.currentWeek();
      await endWeek(f);
      await game.finalizeWeek(week, 100);
      expect(await game.claimable(alice, club)).to.equal(E(12));
    });

    it("at most 4 league tokens", async function () {
      const f = await leagueFixture();
      const { game, feeTok } = f;
      const T = await ethers.getContractFactory("CCMockToken");
      const t4 = await T.deploy("T4", "T4");
      const t5 = await T.deploy("T5", "T5");
      await game.configureLeagueToken(feeTok, true, 1);
      await game.configureLeagueToken(t4, true, 1);
      await expect(game.configureLeagueToken(t5, true, 1)).to.be.revertedWithCustomError(game, "TooManyLeagueTokens");
      await game.configureLeagueToken(t4, true, 2); // re-configuring an existing one is fine
    });
  });

  describe("USD value-matched entry fees (price oracle)", function () {
    const USD = (n) => ethers.parseEther(String(n)); // 1e18-scaled USD

    async function oracleFixture() {
      const f = await leagueFixture();
      const keeper = (await ethers.getSigners())[10];
      await f.game.setPriceKeeper(keeper.address);
      await f.game.setLeagueEntryUsd(USD("0.10"));
      // CORE $0.05, CLUB $0.50 -> entry 2 CORE vs 0.2 CLUB (both $0.10)
      await f.game.updatePrices([f.core, f.club], [USD("0.05"), USD("0.50")]);
      return { ...f, keeper, USD };
    }

    it("a battle costs the same USD value in either token", async function () {
      const f = await oracleFixture();
      const { game, core, club, alice, bob, aliceTeam, bobTeam } = f;
      expect(await game.entryFeeFor(core)).to.equal(E(2));
      expect(await game.entryFeeFor(club)).to.equal(E("0.2"));
      const k0 = await club.balanceOf(bob);
      await battle(f, alice, aliceTeam, bob, bobTeam, alice, club);
      expect(k0 - (await club.balanceOf(bob))).to.equal(E("0.2"));
      expect(await game.weekPot(await game.currentWeek(), club)).to.equal(E("0.4"));
    });

    it("the fee is fixed at creation: player 2 pays what player 1 paid even if the price moves", async function () {
      const f = await oracleFixture();
      const { game, core, alice, bob, keeper, aliceTeam, bobTeam } = f;
      await game.connect(alice).createLeagueGame(core, await commitFor(game, alice, 1n, aliceTeam));
      await game.connect(keeper).updatePrices([core], [USD("0.07")]);
      const b0 = await core.balanceOf(bob);
      await game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids);
      expect(b0 - (await core.balanceOf(bob))).to.equal(E(2));
      expect(await game.entryFeeFor(core)).to.equal(E(0.1) * 10n ** 18n / USD("0.07")); // new games use the new price
    });

    it("stale prices block new league games in that token until the keeper updates", async function () {
      const f = await oracleFixture();
      const { game, core, alice, keeper, aliceTeam } = f;
      await time.increase(86400 + 1);
      await expect(game.connect(alice).createLeagueGame(core, await commitFor(game, alice, 1n, aliceTeam)))
        .to.be.revertedWithCustomError(game, "LeaguePriceStale");
      await game.connect(keeper).updatePrices([core], [USD("0.05")]);
      await game.connect(alice).createLeagueGame(core, await commitFor(game, alice, 1n, aliceTeam));
    });

    it("keeper limits: max +/-50% per update, no first price, keeper or owner only", async function () {
      const f = await oracleFixture();
      const { game, core, club, keeper, carol, feeTok } = f;
      await game.connect(keeper).updatePrices([core], [USD("0.075")]); // +50% ok
      await game.connect(keeper).updatePrices([core], [USD("0.0375")]); // -50% ok
      await expect(game.connect(keeper).updatePrices([core], [USD("0.06")])).to.be.revertedWithCustomError(game, "PriceMoveTooLarge"); // +60%
      await expect(game.connect(keeper).updatePrices([core], [USD("0.018")])).to.be.revertedWithCustomError(game, "PriceMoveTooLarge"); // -52%
      await expect(game.connect(keeper).updatePrices([core], [0])).to.be.revertedWithCustomError(game, "BadPrice");
      await expect(game.connect(carol).updatePrices([core], [USD("0.05")])).to.be.revertedWithCustomError(game, "NotPriceKeeper");
      await expect(game.connect(keeper).updatePrices([core, club], [USD("0.05")])).to.be.revertedWithCustomError(game, "LengthMismatch");
      await expect(game.connect(keeper).updatePrices([carol.address], [USD("1")])).to.be.revertedWithCustomError(game, "NotLeagueToken");
      // a new league token's first price must come from the owner
      await game.configureLeagueToken(feeTok, true, 0);
      await expect(game.connect(keeper).updatePrices([feeTok], [USD("1")])).to.be.revertedWithCustomError(game, "PriceMoveTooLarge");
      await game.updatePrices([core], [USD("5")]); // owner: any correction
      expect((await game.leagueToken(core)).usdPrice).to.equal(USD("5"));
      await game.setPriceKeeper(ZERO);
      await expect(game.connect(keeper).updatePrices([core], [USD("5")])).to.be.revertedWithCustomError(game, "NotPriceKeeper");
    });

    it("scales by token decimals", async function () {
      const f = await oracleFixture();
      const { game } = f;
      const six = await (await ethers.getContractFactory("CCMockToken6")).deploy();
      await game.configureLeagueToken(six, true, 0);
      await game.updatePrices([six], [USD("1")]); // $1 per token
      expect(await game.entryFeeFor(six)).to.equal(100000n); // 0.10 tokens at 6 decimals
    });

    it("setting the USD price to 0 switches back to manual fees; closed tokens stay closed", async function () {
      const f = await oracleFixture();
      const { game, core, club } = f;
      await game.setLeagueEntryUsd(0);
      expect(await game.entryFeeFor(core)).to.equal(ENTRY);
      await game.configureLeagueToken(club, false, CLUB_ENTRY);
      await expect(game.entryFeeFor(club)).to.be.revertedWithCustomError(game, "LeagueClosed");
    });

    it("mixed tokens in league: each player pays $0.10 in their own token, into that token's pot", async function () {
      const f = await oracleFixture();
      const { game, core, club, alice, bob, resolver, marketing, aliceTeam, bobTeam } = f;
      const c0 = await core.balanceOf(bob), k0 = await club.balanceOf(bob);
      await game.connect(alice).createLeagueGame(core, await commitFor(game, alice, 1n, aliceTeam));
      await expect(game.connect(bob).joinLeagueGame(0, club, bobTeam.contracts, bobTeam.ids))
        .to.emit(game, "GameJoined");
      expect(await core.balanceOf(bob)).to.equal(c0);
      expect(k0 - (await club.balanceOf(bob))).to.equal(E("0.2"));
      await game.revealTeam1(0, 1n, aliceTeam.contracts, aliceTeam.ids);
      await game.settle(0, bob.address, await signResult(game, resolver, 0, bob.address));
      const week = await game.currentWeek();
      expect(await game.weekPot(week, core)).to.equal(E(2));
      expect(await game.weekPot(week, club)).to.equal(E("0.2"));
      expect((await game.playerWeek(week, bob)).wins).to.equal(1);
      await endWeek(f);
      await game.finalizeWeek(week, 100);
      expect(await game.claimable(bob, core)).to.equal(E("1.2"));
      expect(await game.claimable(bob, club)).to.equal(E("0.12"));
      expect(await game.claimable(marketing, club)).to.equal(E("0.01")); // 5%
      const now = await game.currentWeek();
      expect(await game.weekPot(now, club)).to.equal(E("0.06")); // unfilled 2nd + 3rd roll over
      expect(await game.weekPot(now, core)).to.equal(E("0.6"));
    });

    it("mixed-token refund returns each player's own token", async function () {
      const f = await oracleFixture();
      const { game, core, club, alice, bob, aliceTeam, bobTeam } = f;
      const a0 = await core.balanceOf(alice), b0 = await club.balanceOf(bob);
      await game.connect(alice).createLeagueGame(core, await commitFor(game, alice, 1n, aliceTeam));
      await game.connect(bob).joinLeagueGame(0, club, bobTeam.contracts, bobTeam.ids);
      await game.revealTeam1(0, 1n, aliceTeam.contracts, aliceTeam.ids);
      await time.increase(48 * 3600 + 7 * 86400 + 2);
      await game.claimTimeout(0);
      expect(await core.balanceOf(alice)).to.equal(a0);
      expect(await club.balanceOf(bob)).to.equal(b0);
      expect(await game.escrowed(core)).to.equal(0);
      expect(await game.escrowed(club)).to.equal(0);
    });

    it("staked games can never be joined in another token", async function () {
      const f = await oracleFixture();
      const { game, core, club, alice, bob, aliceTeam, bobTeam } = f;
      await game.connect(alice).createGame(core, E(100), await commitFor(game, alice, 1n, aliceTeam));
      await expect(game.connect(bob).joinLeagueGame(0, club, bobTeam.contracts, bobTeam.ids))
        .to.be.revertedWithCustomError(game, "NotLeagueGame");
      const b0 = await core.balanceOf(bob);
      await game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids);
      expect(b0 - (await core.balanceOf(bob))).to.equal(E(100));
      expect((await game.getGame(0)).stakeToken2).to.equal(core.target);
    });

    it("joining in a token with a stale price or a closed/non-league token is blocked", async function () {
      const f = await oracleFixture();
      const { game, core, club, alice, bob, keeper, feeTok, aliceTeam, bobTeam } = f;
      await game.connect(alice).createLeagueGame(core, await commitFor(game, alice, 1n, aliceTeam));
      await expect(game.connect(bob).joinLeagueGame(0, feeTok, bobTeam.contracts, bobTeam.ids))
        .to.be.revertedWithCustomError(game, "LeagueClosed");
      await time.increase(86400 + 1);
      await game.connect(keeper).updatePrices([core], [USD("0.05")]); // only CORE refreshed
      await expect(game.connect(bob).joinLeagueGame(0, club, bobTeam.contracts, bobTeam.ids))
        .to.be.revertedWithCustomError(game, "LeaguePriceStale");
      await game.connect(bob).joinLeagueGame(0, core, bobTeam.contracts, bobTeam.ids);
    });

    it("price max age is owner-set within 1h..7d", async function () {
      const f = await oracleFixture();
      const { game, keeper } = f;
      await expect(game.setPriceMaxAge(3599)).to.be.revertedWithCustomError(game, "BadMaxAge");
      await expect(game.setPriceMaxAge(7 * 86400 + 1)).to.be.revertedWithCustomError(game, "BadMaxAge");
      await expect(game.connect(keeper).setLeagueEntryUsd(1)).to.be.revertedWithCustomError(game, "OwnableUnauthorizedAccount");
      await game.setPriceMaxAge(3600);
    });
  });
});
