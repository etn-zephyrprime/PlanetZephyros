const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { E, ZERO, Outcome, Status, deployFixture, commitFor, signResult } = require("./helpers");

const ENTRY = E(1);
let saltCounter = 1000n;

async function leagueFixture() {
  const f = await deployFixture();
  await f.game.configureLeague(f.core, ENTRY, f.treasury.address);
  // Start each test at the beginning of a fresh league week so nothing straddles a boundary.
  const next = (await f.game.currentWeek()) + 1n;
  await time.increaseTo(await f.game.weekStart(next) + 60n);
  return f;
}

// p1 creates a league game, p2 joins, backend reveals, resolver result settles. winner: signer or null (tie).
async function battle(f, p1, t1, p2, t2, winner) {
  const { game, resolver } = f;
  const salt = saltCounter++;
  const id = await game.gamesLength();
  await game.connect(p1).createLeagueGame(await commitFor(game, p1, salt, t1));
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
    const [info] = await game.getWeek(await game.currentWeek());
    expect(info.pot).to.equal(E(2));
    expect(await game.escrowed(core)).to.equal(E(2));
    expect((await game.getGame(id)).status).to.equal(Status.Settled);
  });

  it("top 3 by wins take 60/20/10, treasury 10%; claims pay out and release escrow", async function () {
    const f = await leagueFixture();
    const { game, core, alice, bob, carol, dave, treasury, aliceTeam, bobTeam, carolTeam, daveTeam } = f;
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
    await expect(game.finalizeWeek(week, 100)).to.emit(game, "WeekFinalized");
    const [info] = await game.getWeek(week);
    expect(info.top).to.deep.equal([alice.address, bob.address, carol.address]);
    expect(info.prizes).to.deep.equal([E(12), E(4), E(2)]);
    expect(await game.claimable(treasury)).to.equal(E(2));
    await expect(game.finalizeWeek(week, 100)).to.be.revertedWithCustomError(game, "AlreadyFinalized");

    // Anyone can trigger a claim; the tokens go to the winner.
    const a0 = await core.balanceOf(alice);
    await game.connect(dave).claimPrize(alice.address);
    expect(await core.balanceOf(alice) - a0).to.equal(E(12));
    await expect(game.claimPrize(alice.address)).to.be.revertedWithCustomError(game, "NothingToClaim");
    await game.claimPrize(bob.address);
    await game.claimPrize(carol.address);
    await game.claimPrize(treasury.address);
    expect(await core.balanceOf(treasury)).to.equal(E(2));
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
    const { game, alice, bob, treasury, aliceTeam, bobTeam } = f;
    await battle(f, alice, aliceTeam, bob, bobTeam, alice); // only one player with wins; pot 2
    const week = await game.currentWeek();
    await endWeek(f);
    await endWeek(f); // finalize late: two weeks on
    await game.finalizeWeek(week, 100);
    const [info] = await game.getWeek(week);
    expect(info.prizes).to.deep.equal([E("1.2"), 0n, 0n]);
    expect(await game.claimable(alice)).to.equal(E("1.2"));
    expect(await game.claimable(treasury)).to.equal(E("0.2"));
    const [now] = await game.getWeek(await game.currentWeek());
    expect(now.pot).to.equal(E("0.6"));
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
    const { game, resolver, alice, bob, aliceTeam, bobTeam } = f;
    const week = await game.currentWeek();
    await game.connect(alice).createLeagueGame(await commitFor(game, alice, 1n, aliceTeam));
    await game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids);
    await game.revealTeam1(0, 1n, aliceTeam.contracts, aliceTeam.ids);
    await endWeek(f);
    await game.settle(0, alice.address, await signResult(game, resolver, 0, alice.address));
    expect((await game.getWeek(week))[0].pot).to.equal(0);
    expect((await game.getWeek(week + 1n))[0].pot).to.equal(E(2));
    expect((await game.playerWeek(week + 1n, alice)).wins).to.equal(1);
  });

  it("forfeit counts as a win for player 2", async function () {
    const f = await leagueFixture();
    const { game, alice, bob, aliceTeam, bobTeam } = f;
    await game.connect(alice).createLeagueGame(await commitFor(game, alice, 1n, aliceTeam));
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
    await game.connect(alice).createLeagueGame(await commitFor(game, alice, 1n, aliceTeam));
    await game.connect(alice).cancelUnjoinedGame(0);
    await game.connect(alice).createLeagueGame(await commitFor(game, alice, 2n, aliceTeam));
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
    await game.connect(alice).createLeagueGame(await commitFor(game, alice, 1n, aliceTeam));
    for (const id of [1, 2, 3]) await kin.connect(alice).transferFrom(alice.address, bob.address, id);
    await game.connect(bob).joinGame(0, aliceTeam.contracts, aliceTeam.ids);
    for (const id of [1, 2, 3]) await kin.connect(bob).transferFrom(bob.address, alice.address, id);
    await expect(game.revealTeam1(0, 1n, aliceTeam.contracts, aliceTeam.ids)).to.be.revertedWithCustomError(game, "SharedNft");
  });

  it("entry fee is snapshotted per game; 0 closes the league; token is fixed", async function () {
    const f = await leagueFixture();
    const { game, core, other, treasury, alice, bob, aliceTeam, bobTeam } = f;
    await game.connect(alice).createLeagueGame(await commitFor(game, alice, 1n, aliceTeam));
    await game.configureLeague(core, E(5), treasury.address);
    const b0 = await core.balanceOf(bob);
    await game.connect(bob).joinGame(0, bobTeam.contracts, bobTeam.ids);
    expect(b0 - (await core.balanceOf(bob))).to.equal(ENTRY);
    await game.configureLeague(core, 0, treasury.address);
    await expect(game.connect(alice).createLeagueGame(await commitFor(game, alice, 2n, aliceTeam)))
      .to.be.revertedWithCustomError(game, "LeagueClosed");
    await expect(game.configureLeague(other, ENTRY, treasury.address)).to.be.revertedWithCustomError(game, "LeagueTokenFixed");
  });

  it("treasury defaults to the deployer", async function () {
    const { game, owner } = await deployFixture();
    expect(await game.leagueTreasury()).to.equal(owner.address);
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
    const { game, core, team, alice, bob, resolver, aliceTeam, bobTeam } = f;
    await battle(f, alice, aliceTeam, bob, bobTeam, alice);
    expect(await core.balanceOf(team)).to.equal(0);
    await game.connect(alice).createGame(core, E(100), await commitFor(game, alice, 9n, aliceTeam));
    const id = (await game.gamesLength()) - 1n;
    await game.connect(bob).joinGame(id, bobTeam.contracts, bobTeam.ids);
    await game.revealTeam1(id, 9n, aliceTeam.contracts, aliceTeam.ids);
    await game.settle(id, bob.address, await signResult(game, resolver, id, bob.address));
    expect(await core.balanceOf(team)).to.equal(E(4));
    expect(await game.escrowed(core)).to.equal(E(2)); // only the league pot remains
  });
});
