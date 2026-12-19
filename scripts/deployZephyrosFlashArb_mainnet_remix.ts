// Deploys ZephyrosFlashArb (the ETN bot's flash-arbitrage executor) to Electroneum MAINNET via
// Remix's injected provider — same workflow as deployPremiumSubscription_mainnet_remix.ts.
//
// What it is: a contract that runs WETN -> ... -> WETN loops across ElectroSwap V3 pools and V2 pairs
// as one atomic transaction, borrowing the first hop (flash swap), so it holds no capital. Only
// EXECUTOR (the bot's hot wallet) or OWNER can run a loop; profit is unwrapped and sent to RECIPIENT
// as native ETN. A loop that doesn't pay reverts. See contracts/arb/ZephyrosFlashArb.sol's header.
//
// Tested: tests/arb/ZephyrosFlashArb.test.js (mocks) and tests/arb/ZephyrosFlashArb.fork.test.js
// (a local fork of mainnet: opened a real BOLT gap between the V2 pair and the V3 pool and closed it,
// quote == execution to the wei, ~203k gas).
//
// Before running:
//  1. In Remix, compile contracts/arb/ZephyrosFlashArb.sol with:
//       Solidity: 0.8.24, Enable optimization (200 runs), EVM Version: london, Enable viaIR
//     (london: same reason as every other contract here — no PUSH0/MCOPY surprises on Electroneum.)
//  2. In "Deploy & Run Transactions", set Environment to "Injected Provider - MetaMask", with MetaMask
//     connected to Electroneum MAINNET (chain id 52014), on the account you want as OWNER.
//  3. Fill in EXECUTOR below: the address of the NEW hot wallet the bot will trade from
//     (ETN_BOT_ARB_PRIVATE_KEY on Render). Use a fresh wallet, not the accumulator bot's or the admin
//     wallet: it only needs gas money (a few hundred ETN), never trading capital, and keeping it
//     separate means the two bots never fight over nonces.
//  4. Check RECIPIENT (where profit goes). It defaults to OWNER.
//  5. Right click this file in the file explorer -> "Run".
//
// After running, the console prints the address, reads every setting back, and simulates a quote on
// the real pools (nothing is sent) to prove the callbacks work against the live contracts.

import { ethers } from 'ethers'
import { deploy } from './ethers-lib'

// Your admin wallet — the one connected in MetaMask (the deployer). Can change executor/recipient and rescue funds.
const OWNER: string = '0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099'

// TODO: fill in — the new bot hot wallet's ADDRESS (never paste a private key into Remix).
const EXECUTOR: string = '0x0000000000000000000000000000000000000000'

// Where profit goes, as native ETN. Change it any time later with setRecipient().
const RECIPIENT: string = OWNER

// Wrapped ETN (WETN9) on mainnet — the token every loop starts and ends in.
const WETN: string = '0x138DAFbDA0CCB3d8E39C19edb0510Fc31b7C1c77'

// Pools used by the post-deploy quote check (read live 2026-12-19).
const BOLT: string = '0x043fAa1b5C5FC9a7dc35171f290c29ECDE0cCff1'
const V3_BOLT_WETN: string = '0x2Df6c494B5e96b781b5cB410C4889D4f079bad30' // V3, 0.3%
const V2_BOLT_WETN: string = '0x4D2b867FCa568B5DC6367646811FaA4ED3C0520F' // V2, 0.3%

const ZERO_ADDRESS: string = '0x0000000000000000000000000000000000000000'
const CHAIN_ID = 52014

;(async () => {
  try {
    if (EXECUTOR === ZERO_ADDRESS) throw new Error('Set EXECUTOR at the top of this script before running.')
    for (const [name, a] of [['OWNER', OWNER], ['EXECUTOR', EXECUTOR], ['RECIPIENT', RECIPIENT]]) {
      if (!ethers.utils.isAddress(a)) throw new Error(`${name} is not a valid address: ${a}`)
    }
    if (EXECUTOR.toLowerCase() === OWNER.toLowerCase()) {
      console.log('WARNING: EXECUTOR is the OWNER wallet. That works, but the bot would then need the owner key — a separate hot wallet is safer.')
    }

    const provider = new ethers.providers.Web3Provider(web3Provider)
    const net = await provider.getNetwork()
    if (net.chainId !== CHAIN_ID) throw new Error(`MetaMask is on chain ${net.chainId}, not Electroneum mainnet (${CHAIN_ID}).`)
    const from = await provider.getSigner().getAddress()
    if (from.toLowerCase() !== OWNER.toLowerCase()) {
      console.log(`NOTE: deploying from ${from}, but OWNER is ${OWNER}. OWNER (not the deployer) will control the contract.`)
    }

    const arb = await deploy('ZephyrosFlashArb', [WETN, OWNER, EXECUTOR, RECIPIENT])
    console.log(`ZephyrosFlashArb deployed to MAINNET: ${arb.address}`)
    console.log(`  tx: ${arb.deployTransaction.hash}`)

    console.log('')
    console.log('=== Read back ===')
    console.log(`owner():     ${await arb.owner()}`)
    console.log(`executor():  ${await arb.executor()}`)
    console.log(`recipient(): ${await arb.recipient()}`)
    console.log(`WETN():      ${await arb.WETN()}`)

    console.log('')
    console.log('=== Live quote check (simulation only — nothing is sent) ===')
    const hop = (pool: string, tokenIn: string, tokenOut: string, kind: number) => ({ pool, tokenIn, tokenOut, kind, v2FeeBps: kind === 1 ? 30 : 0 })
    const routes = [
      [hop(V3_BOLT_WETN, WETN, BOLT, 0), hop(V2_BOLT_WETN, BOLT, WETN, 1)],
      [hop(V2_BOLT_WETN, WETN, BOLT, 1), hop(V3_BOLT_WETN, BOLT, WETN, 0)],
    ]
    const sizes = ['100', '1000', '10000'].map((s) => ethers.utils.parseEther(s))
    const [profits] = await arb.callStatic.quoteBatch(routes, [sizes, sizes])
    console.log(`BOLT V3 -> V2 profit at 100 / 1k / 10k ETN: ${profits[0].map((p: any) => ethers.utils.formatEther(p)).join(' / ')}`)
    console.log(`BOLT V2 -> V3 profit at 100 / 1k / 10k ETN: ${profits[1].map((p: any) => ethers.utils.formatEther(p)).join(' / ')}`)
    console.log('(All zeros is normal — the pools are usually in line. A revert here, rather than zeros, would mean a problem.)')
    const states = await arb.poolStates([V3_BOLT_WETN, V2_BOLT_WETN], [0, 1])
    console.log(`poolStates() read at block ${states.blockNumber.toString()} — OK`)

    console.log('')
    console.log('=== Next steps ===')
    console.log('1. Verify the contract on Blockscout (blockexplorer.electroneum.com) with the same compiler settings:')
    console.log(`   constructor args: ${WETN}, ${OWNER}, ${EXECUTOR}, ${RECIPIENT}`)
    console.log('2. Send the EXECUTOR wallet a few hundred ETN for gas (it never needs trading capital).')
    console.log('3. On Render, set:')
    console.log(`     ETN_BOT_ARB_ENABLED=true`)
    console.log(`     ETN_BOT_ARB_CONTRACT=${arb.address}`)
    console.log('     ETN_BOT_ARB_PRIVATE_KEY=<the EXECUTOR wallet key>')
    console.log('     ETN_BOT_ARB_MODE=paper   (watch the logs first; switch to live when happy)')
  } catch (e) {
    console.log(e.message)
  }
})()
