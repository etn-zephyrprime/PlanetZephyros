// Deploys CoreClashGameV2 (staked battles + weekly league) and applies its configuration, using Remix's injected provider.
// Replaces the drained V1 game (0xBB9ec09EAB6D680E2A6c4794C34A9B3C0208fce2), which is not touched.
//
// Before running:
//  1. In Remix, compile contracts/coreclash/CoreClashGameV2.sol with:
//       Solidity: 0.8.24, optimization enabled (200 runs), EVM Version: london, viaIR enabled.
//     London, not cancun: Electroneum's EVM does not support PUSH0/MCOPY (see hardhat.config.js).
//     If USE_MOCKS is true, also compile contracts/coreclash/mocks/CoreClashMocks.sol.
//     Fill in every REQUIRED value below first (the script stops until you do).
//  2. Set RESOLVER below to the address of a FRESH backend key. Don't reuse the V1 backend key
//     (0x21e00566…). The resolver signs game results. It can only choose between the two
//     players of a fully revealed game and can never move escrowed stakes, but it still
//     belongs only on the backend server (Render env), never on this machine or in the repo.
//  3. In "Deploy & Run Transactions", set Environment to "Injected Provider - MetaMask", connected to
//     Electroneum Testnet (chain id 5201420) for testing or Electroneum Mainnet (chain id 52014).
//  4. Right click this file in the file explorer -> "Run".
//
// The deployer configures everything, then OFFERS ownership to OWNER (Ownable2Step).
// If the deployer isn't OWNER, finish by calling acceptOwnership() from the OWNER wallet:
// in Remix, "At Address" with the printed game address, then acceptOwnership.
// Verify on the block explorer with Remix's contract verification plugin, or the explorer's own
// verify page (constructor args are printed at the end).

import { ethers } from 'ethers'
import { deploy } from './ethers-lib'

const USE_MOCKS: boolean = true // true = testnet mock CORE + mock NFT collection. false = mainnet addresses below.

const OWNER: string = '0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099'
const RESOLVER: string = '0x0000000000000000000000000000000000000000' // <- set to the new backend key's address
// Marketing wallet: receives half of every staked fee and 5% of every league pot. REQUIRED.
// (V1 sent its team + host shares to 0x4Eb4b9Ce208711A0EA1BefF57C83BD66BC563378.)
// Changeable later with setMarketingWallet.
const MARKETING_WALLET: string = '' // REQUIRED

const FEE_BPS: number = 400 // 4% of staked pots: half to MARKETING_WALLET, half burned. Max 1000.
const REVEAL_WINDOW_SECONDS: number = 48 * 3600 // safety net only: the backend reveals within seconds of a join

// CORE stake config. CORE burns on transfer(address(0)), so the burn share is a real supply burn
// (and shows up in the CORE burn watcher). minStake / feeMinPot are in whole CORE.
const CORE_MIN_STAKE: string = '1'
const CORE_FEE_MIN_POT: string = '10' // V1's threshold: no fee on pots under 10 CORE

// CLUB stake config (staked mode). CLUB rejects transfer(address(0)), so its burn share goes to
// 0x...dEaD (same as ArgusV2's CLUB burn). Whole CLUB. REQUIRED: CLUB isn't priced like CORE,
// so pick amounts of similar value. The script refuses to run while any REQUIRED value is ''.
const CLUB_MIN_STAKE: string = ''
const CLUB_FEE_MIN_POT: string = ''

// Weekly league mode: each player pays the entry fee per battle into that token's weekly pot. A battle
// is always CORE vs CORE or CLUB vs CLUB. ONE leaderboard: the weekly top 3 by wins get 60% / 20% /
// 10% of EACH pot, 5% is burned (fixed in the contract) and the last 5% goes to MARKETING_WALLET.
//
// Entry fees are VALUE-MATCHED: every league battle costs LEAGUE_ENTRY_USD, in CORE or in CLUB,
// at the prices your oracle posts. PRICE_KEEPER is the oracle's wallet (a fresh key, like RESOLVER).
// It must post each token's price at least every PRICE_MAX_AGE_HOURS, or new league games in that
// token pause until it does. It can move a price at most +/-50% per update. The first prices
// are posted by this script (as owner) from CORE_USD_PRICE / CLUB_USD_PRICE: current USD per
// 1 whole token, e.g. '0.0123'.
const LEAGUE_ENTRY_USD: string = '0.10'
const PRICE_KEEPER: string = '0x0000000000000000000000000000000000000000' // REQUIRED
const PRICE_MAX_AGE_HOURS: number = 24
const CORE_USD_PRICE: string = '' // REQUIRED
const CLUB_USD_PRICE: string = '' // REQUIRED
// Manual fallback fees (whole tokens), only used if you ever turn value matching off with
// setLeagueEntryUsd(0). '0' = that token's league closes while matching is off.
const CORE_LEAGUE_MANUAL_FEE: string = '1'
const CLUB_LEAGUE_MANUAL_FEE: string = '0'

const MAINNET_CORE: string = '0x309B916b3A90cb3E071697Ea9680e9217A30066f'
const MAINNET_CLUB: string = '0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131'
const MAINNET_COLLECTIONS: { [label: string]: string } = {
  'Verdant Kin (VKIN)': '0x3fc7665B1F6033FF901405CdDF31C2E04B8A2AB4',
  'Verdant Queen (VQLE)': '0x8cFBB04c54d35e2e8471Ad9040D40D73C08136f0',
  'Aether Scions (SCIONS)': '0xAc620b1A3dE23F4EB0A69663613baBf73F6C535D',
}
// Guardians of Erevos (EVG) is a COMPROMISED collection and is no longer part of Core Clash. It must never be
// whitelisted: the script refuses to, and the backend treats an EVG card as breaking the team rules anyway.
const COMPROMISED_COLLECTIONS: string[] = ['0x5C81a5609EaeEF7962F1D089D6343F9790387901']

const MAINNET_CHAIN_ID = 52014
const TESTNET_CHAIN_ID = 5201420
const ZERO_ADDRESS: string = ethers.constants.AddressZero

const waitTx = async (tx: any) => {
  await (await tx).wait()
}

;(async () => {
  try {
    if (CLUB_MIN_STAKE === '' || CLUB_FEE_MIN_POT === '' || CORE_USD_PRICE === '' || CLUB_USD_PRICE === '') {
      throw new Error('Set CLUB_MIN_STAKE, CLUB_FEE_MIN_POT, CORE_USD_PRICE and CLUB_USD_PRICE at the top of this script.')
    }
    if (!ethers.utils.isAddress(MARKETING_WALLET) || MARKETING_WALLET === ZERO_ADDRESS) {
      throw new Error('Set MARKETING_WALLET at the top of this script (receives half the staked fee + 5% of league pots).')
    }
    if (PRICE_KEEPER === ZERO_ADDRESS) {
      throw new Error('Set PRICE_KEEPER at the top of this script (address of the oracle key).')
    }
    if (PRICE_KEEPER.toLowerCase().startsWith('0x21e00566')) {
      throw new Error('PRICE_KEEPER is the V1 backend key. Generate a fresh key for V2.')
    }
    if (RESOLVER === ZERO_ADDRESS) {
      throw new Error('Set RESOLVER at the top of this script (address of the new backend key) before running.')
    }
    if (RESOLVER.toLowerCase().startsWith('0x21e00566')) {
      throw new Error('RESOLVER is the V1 backend key. Generate a fresh key for V2.')
    }

    const provider = new ethers.providers.Web3Provider(web3Provider)
    const { chainId } = await provider.getNetwork()
    if (USE_MOCKS && chainId === MAINNET_CHAIN_ID) {
      throw new Error('USE_MOCKS is true but MetaMask is on MAINNET. Set USE_MOCKS = false for a mainnet deploy.')
    }
    if (!USE_MOCKS && chainId !== MAINNET_CHAIN_ID) {
      throw new Error(`USE_MOCKS is false but chain id is ${chainId}, not mainnet (${MAINNET_CHAIN_ID}).`)
    }
    console.log(`Chain id ${chainId}${chainId === TESTNET_CHAIN_ID ? ' (testnet)' : ''}`)

    let core: string = MAINNET_CORE
    let club: string = MAINNET_CLUB
    let collections: { [label: string]: string } = MAINNET_COLLECTIONS

    if (USE_MOCKS) {
      const coreMock = await deploy('CCMockZeroBurnToken', [])
      const clubMock = await deploy('CCMockToken', ['Club', 'CLUB'])
      const nftMock = await deploy('CCMockNFT', [])
      const me = await coreMock.signer.getAddress()
      await waitTx(coreMock.mint(me, ethers.utils.parseEther('100000')))
      await waitTx(clubMock.mint(me, ethers.utils.parseEther('1000000')))
      club = clubMock.address
      for (let id = 1; id <= 6; id++) await waitTx(nftMock.mint(me, id))
      core = coreMock.address
      collections = { 'Mock NFT': nftMock.address }
      console.log(`Mocks: CORE ${core} (100k minted to you), CLUB ${club} (1M minted to you), NFT ${nftMock.address} (ids 1-6 minted to you)`)
      console.log('Mint more to a second test wallet with mint(address, ...) on each mock to play both sides.')
    }

    // The deployer is the initial owner so it can configure. Ownership is offered to OWNER at the end.
    const signerAddress = await provider.getSigner().getAddress()
    const ctorArgs = [signerAddress, RESOLVER, MARKETING_WALLET]
    const game = await deploy('CoreClashGameV2', ctorArgs)
    console.log(`CoreClashGameV2: ${game.address}`)

    await waitTx(
      game.configureToken(
        core,
        true,
        true,
        ethers.utils.parseEther(CORE_MIN_STAKE),
        ethers.utils.parseEther(CORE_FEE_MIN_POT),
      ),
    )
    await waitTx(
      game.configureToken(
        club,
        true,
        false,
        ethers.utils.parseEther(CLUB_MIN_STAKE),
        ethers.utils.parseEther(CLUB_FEE_MIN_POT),
      ),
    )
    for (const [label, address] of Object.entries(collections)) {
      if (COMPROMISED_COLLECTIONS.some((c) => c.toLowerCase() === address.toLowerCase())) {
        throw new Error(`${label} ${address} is a compromised collection and must not be whitelisted`)
      }
      await waitTx(game.setCollection(address, true))
      console.log(`Collection allowed: ${label} ${address}`)
    }
    await waitTx(game.configureLeagueToken(core, true, ethers.utils.parseEther(CORE_LEAGUE_MANUAL_FEE)))
    await waitTx(game.configureLeagueToken(club, true, ethers.utils.parseEther(CLUB_LEAGUE_MANUAL_FEE)))
    await waitTx(game.setPriceKeeper(PRICE_KEEPER))
    await waitTx(game.setPriceMaxAge(PRICE_MAX_AGE_HOURS * 3600))
    await waitTx(
      game.updatePrices([core, club], [ethers.utils.parseEther(CORE_USD_PRICE), ethers.utils.parseEther(CLUB_USD_PRICE)]),
    )
    await waitTx(game.setLeagueEntryUsd(ethers.utils.parseEther(LEAGUE_ENTRY_USD)))
    const coreFee = ethers.utils.formatEther(await game.entryFeeFor(core))
    const clubFee = ethers.utils.formatEther(await game.entryFeeFor(club))
    console.log(`League: ${LEAGUE_ENTRY_USD} per player per battle = ${coreFee} CORE / ${clubFee} CLUB right now`)
    console.log(`League: price keeper ${PRICE_KEEPER} (max age ${PRICE_MAX_AGE_HOURS}h), marketing ${MARKETING_WALLET}`)
    await waitTx(game.setFeeBps(FEE_BPS))
    await waitTx(game.setRevealWindow(REVEAL_WINDOW_SECONDS))
    console.log(`Configured: staked fee ${FEE_BPS} bps (half marketing, half burn), league burn 5% + marketing 5%, reveal window ${REVEAL_WINDOW_SECONDS}s, min stake ${CORE_MIN_STAKE} CORE / ${CLUB_MIN_STAKE} CLUB`)

    // Read back so a silent misconfiguration shows up here, not in the first real game.
    const cfg = await game.tokenConfig(core)
    if (!cfg.allowed || !cfg.burnViaZero) throw new Error('CORE token config did not apply')
    const clubCfg = await game.tokenConfig(club)
    if (!clubCfg.allowed || clubCfg.burnViaZero) throw new Error('CLUB token config did not apply')
    if (!(await game.leagueToken(core)).open || !(await game.leagueToken(club)).open) throw new Error('League tokens did not apply')
    if ((await game.priceKeeper()).toLowerCase() !== PRICE_KEEPER.toLowerCase()) throw new Error('Price keeper mismatch')
    if ((await game.resolver()).toLowerCase() !== RESOLVER.toLowerCase()) throw new Error('Resolver mismatch')
    if ((await game.marketingWallet()).toLowerCase() !== MARKETING_WALLET.toLowerCase()) throw new Error('Marketing wallet mismatch')
    if ((await game.feeBps()) !== FEE_BPS) throw new Error('Fee did not apply')
    for (const address of Object.values(collections)) {
      if (!(await game.allowedCollection(address))) throw new Error(`Collection ${address} not allowed`)
    }
    for (const address of COMPROMISED_COLLECTIONS) {
      if (await game.allowedCollection(address)) throw new Error(`Compromised collection ${address} is whitelisted`)
    }

    if (signerAddress.toLowerCase() !== OWNER.toLowerCase()) {
      await waitTx(game.transferOwnership(OWNER))
      console.log(`Ownership OFFERED to ${OWNER}. It is NOT final until that wallet calls acceptOwnership().`)
    } else {
      console.log(`Owner: ${OWNER} (deployer).`)
    }

    console.log(`Verification constructor args: ${JSON.stringify(ctorArgs)}`)
    console.log(
      `ABI-encoded: ${ethers.utils.defaultAbiCoder.encode(['address', 'address', 'address'], ctorArgs)}`,
    )
    console.log('Done. Verify the contract on the block explorer, then give the address to the backend config.')
  } catch (e: any) {
    console.log(e.message)
  }
})()
