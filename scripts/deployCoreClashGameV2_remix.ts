// Deploys CoreClashGameV2 (staked battles + weekly league) and applies its configuration, using Remix's injected provider.
// Replaces the drained V1 game (0xBB9ec09EAB6D680E2A6c4794C34A9B3C0208fce2), which is not touched.
//
// Before running:
//  1. In Remix, compile contracts/coreclash/CoreClashGameV2.sol with:
//       Solidity: 0.8.24, optimization enabled (200 runs), EVM Version: london, viaIR enabled.
//     London, not cancun: Electroneum's EVM does not support PUSH0/MCOPY (see hardhat.config.js).
//     If USE_MOCKS is true, also compile contracts/coreclash/mocks/CoreClashMocks.sol.
//     Fill in the CLUB amounts below first (the script stops until you do).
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
// Team and host fee wallets: the same wallet V1 used for both (set 2026-01-21).
const TEAM_WALLET: string = '0x4Eb4b9Ce208711A0EA1BefF57C83BD66BC563378'
const HOST_WALLET: string = '0x4Eb4b9Ce208711A0EA1BefF57C83BD66BC563378'

const FEE_BPS: number = 500 // 5%, V1's fee. Split 2/5 team, 2/5 host, 1/5 burn. Max 1000.
const REVEAL_WINDOW_SECONDS: number = 48 * 3600 // safety net only: the backend reveals within seconds of a join

// CORE stake config. CORE burns on transfer(address(0)), so the burn share is a real supply burn
// (and shows up in the CORE burn watcher). minStake / feeMinPot are in whole CORE.
const CORE_MIN_STAKE: string = '1'
const CORE_FEE_MIN_POT: string = '10' // V1's threshold: no fee on pots under 10 CORE

// CLUB stake config (staked mode). CLUB rejects transfer(address(0)), so its burn share goes to
// 0x...dEaD (same as ArgusV2's CLUB burn). Whole CLUB. REQUIRED: CLUB isn't priced like CORE,
// so pick amounts of similar value — the script refuses to run while these are ''.
const CLUB_MIN_STAKE: string = ''
const CLUB_FEE_MIN_POT: string = ''

// Weekly league mode: each player pays the token's entry fee per battle into that token's weekly
// pot. A battle is always CORE vs CORE or CLUB vs CLUB. ONE leaderboard: the weekly top 3 by wins
// get 60% / 20% / 10% of EACH pot, the rest goes to LEAGUE_TREASURY ('' = the deployer wallet).
// Whole tokens; '0' = that token's league closed.
const CORE_LEAGUE_ENTRY_FEE: string = '1'
const CLUB_LEAGUE_ENTRY_FEE: string = '' // REQUIRED, see above
const LEAGUE_TREASURY: string = ''

const MAINNET_CORE: string = '0x309B916b3A90cb3E071697Ea9680e9217A30066f'
const MAINNET_CLUB: string = '0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131'
const MAINNET_COLLECTIONS: { [label: string]: string } = {
  'Verdant Kin (VKIN)': '0x3fc7665B1F6033FF901405CdDF31C2E04B8A2AB4',
  'Verdant Queen (VQLE)': '0x8cFBB04c54d35e2e8471Ad9040D40D73C08136f0',
  'Aether Scions (SCIONS)': '0xAc620b1A3dE23F4EB0A69663613baBf73F6C535D',
  'Guardians of Erevos (EVG)': '0x5C81a5609EaeEF7962F1D089D6343F9790387901',
}

const MAINNET_CHAIN_ID = 52014
const TESTNET_CHAIN_ID = 5201420
const ZERO_ADDRESS: string = ethers.constants.AddressZero

const waitTx = async (tx: any) => {
  await (await tx).wait()
}

;(async () => {
  try {
    if (CLUB_MIN_STAKE === '' || CLUB_FEE_MIN_POT === '' || CLUB_LEAGUE_ENTRY_FEE === '') {
      throw new Error('Set CLUB_MIN_STAKE, CLUB_FEE_MIN_POT and CLUB_LEAGUE_ENTRY_FEE at the top of this script.')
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
    const ctorArgs = [signerAddress, RESOLVER, TEAM_WALLET, HOST_WALLET]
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
      await waitTx(game.setCollection(address, true))
      console.log(`Collection allowed: ${label} ${address}`)
    }
    const treasury = LEAGUE_TREASURY === '' ? signerAddress : LEAGUE_TREASURY
    await waitTx(game.configureLeagueToken(core, ethers.utils.parseEther(CORE_LEAGUE_ENTRY_FEE)))
    await waitTx(game.configureLeagueToken(club, ethers.utils.parseEther(CLUB_LEAGUE_ENTRY_FEE)))
    await waitTx(game.setLeagueTreasury(treasury))
    console.log(`League: entry ${CORE_LEAGUE_ENTRY_FEE} CORE / ${CLUB_LEAGUE_ENTRY_FEE} CLUB per player, treasury ${treasury}`)
    await waitTx(game.setFeeBps(FEE_BPS))
    await waitTx(game.setRevealWindow(REVEAL_WINDOW_SECONDS))
    console.log(`Configured: fee ${FEE_BPS} bps, reveal window ${REVEAL_WINDOW_SECONDS}s, min stake ${CORE_MIN_STAKE} CORE / ${CLUB_MIN_STAKE} CLUB`)

    // Read back so a silent misconfiguration shows up here, not in the first real game.
    const cfg = await game.tokenConfig(core)
    if (!cfg.allowed || !cfg.burnViaZero) throw new Error('CORE token config did not apply')
    const clubCfg = await game.tokenConfig(club)
    if (!clubCfg.allowed || clubCfg.burnViaZero) throw new Error('CLUB token config did not apply')
    if (!(await game.isLeagueToken(core)) || !(await game.isLeagueToken(club))) throw new Error('League tokens did not apply')
    if ((await game.resolver()).toLowerCase() !== RESOLVER.toLowerCase()) throw new Error('Resolver mismatch')
    for (const address of Object.values(collections)) {
      if (!(await game.allowedCollection(address))) throw new Error(`Collection ${address} not allowed`)
    }

    if (signerAddress.toLowerCase() !== OWNER.toLowerCase()) {
      await waitTx(game.transferOwnership(OWNER))
      console.log(`Ownership OFFERED to ${OWNER}. It is NOT final until that wallet calls acceptOwnership().`)
    } else {
      console.log(`Owner: ${OWNER} (deployer).`)
    }

    console.log(`Verification constructor args: ${JSON.stringify(ctorArgs)}`)
    console.log(
      `ABI-encoded: ${ethers.utils.defaultAbiCoder.encode(['address', 'address', 'address', 'address'], ctorArgs)}`,
    )
    console.log('Done. Verify the contract on the block explorer, then give the address to the backend config.')
  } catch (e: any) {
    console.log(e.message)
  }
})()
