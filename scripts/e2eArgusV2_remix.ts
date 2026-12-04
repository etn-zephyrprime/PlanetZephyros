// End-to-end check of a deployed ArgusV2 from Remix: purchase -> split -> forced slice failure -> retry -> refund.
// Mirrors scripts/e2eArgusV2.js (Hardhat). Run it against a live testnet deployment.
//
// Before running:
//  1. Set PROXY below to the deployed ArgusV2 proxy address.
//  2. In "Deploy & Run Transactions", set Environment to "Injected Provider - MetaMask" on Electroneum Testnet.
//     Import the operator's key into MetaMask, and set OPERATOR_INDEX to its position in the accounts list.
//     The buyer (BUYER_INDEX, default 0) needs testnet ETN for three native PnL periods plus gas.
//  3. Compile ArgusV2.sol and ArgusV2Proxy.sol with 0.8.24, optimization (200 runs), viaIR, london.
//  4. Right click this file in the file explorer -> "Run". Results print to the terminal.
// Minimum outputs are 1 because the testnet router is a fixed-rate mock. Use live quotes on mainnet.

import { ethers } from 'ethers'

const PROXY: string = '' // deployed ArgusV2 proxy address
const BUYER_INDEX: number = 0
const OPERATOR_INDEX: number = 1

const NATIVE: string = ethers.constants.AddressZero
const ZERO_NODE: string = ethers.constants.HashZero
const BPS = ethers.BigNumber.from(10000)
const DEV_BPS = ethers.BigNumber.from(5000)
const ABI_ARGUS_PARTS = [
  'function operator() view returns (address)',
  'function swapRouter() view returns (address)',
  'function coreToken() view returns (address)',
  'function burnTokenList(uint256) view returns (address)',
  'function burnTokens(address) view returns (uint16 bps, uint8 method)',
  'function payTokens(address) view returns (bool enabled, uint256 membershipPricePerMonth, uint256 annualMembershipPricePerYear, uint256 pnlPricePerPeriod)',
  'function escrowed(address) view returns (uint256)',
  'function totalBurned(address) view returns (uint256)',
  'function pendingBurn(address, address) view returns (uint256)',
  'function pendingBurnByPayToken(address) view returns (uint256)',
  'function splitDestination() view returns (address)',
  'function purchasePnlPeriods(address payToken, address trackedWallet, tuple(uint8 periodType, uint16 year, uint64 periodEnd)[] periods, bytes32 activatedDomainNode) payable',
  'function executeSplitForPeriod(address payToken, uint256 amount, uint256[] minOuts, uint256 deadline)',
  'function retryPendingBurn(address payToken, address burnToken, uint256 amount, uint256 minOut, uint256 deadline)',
  'function refundPnlPeriod(address payToken, address to, uint256 amount)',
  'event PnlPeriodPurchased(address indexed payer, address indexed trackedWallet, address indexed payToken, uint8 periodType, uint16 year, uint64 periodEnd, uint256 amountPaid)',
  'event PnlPeriodSplitExecuted(address indexed operator, address indexed payToken, uint256 amount, uint256 devAmount, address splitDestination)',
  'event BurnSliceFailed(address indexed payToken, address indexed burnToken, uint256 amount)',
  'event PnlPeriodRefunded(address indexed operator, address indexed payToken, address indexed to, uint256 amount)',
]
const ABI_ROUTER = ['function WETH() view returns (address)']

const assert = (ok: boolean, message: string) => {
  if (!ok) throw new Error(`Assertion failed: ${message}`)
}

const findEvent = (receipt: any, iface: ethers.utils.Interface, name: string): any => {
  for (const log of receipt.logs) {
    try {
      const parsed = iface.parseLog(log)
      if (parsed.name === name) return parsed
    } catch (_) {
      // Log from another contract or topic, skip.
    }
  }
  return null
}

;(async () => {
  try {
    assert(PROXY !== '', 'set PROXY at the top of this script')

    const web3 = new ethers.providers.Web3Provider(web3Provider)
    const buyer = web3.getSigner(BUYER_INDEX)
    const operator = web3.getSigner(OPERATOR_INDEX)
    const buyerAddress = await buyer.getAddress()
    const argus = new ethers.Contract(PROXY, ABI_ARGUS_PARTS, buyer)
    const argusOp = argus.connect(operator)
    const iface = argus.interface

    assert((await argus.operator()) === (await operator.getAddress()), 'OPERATOR_INDEX is not the configured operator')

    const router = new ethers.Contract(await argus.swapRouter(), ABI_ROUTER, buyer)
    const weth: string = await router.WETH()
    const core: string = await argus.coreToken()

    const burnTokens: string[] = []
    for (let i = 0; i < 10; i++) {
      try {
        burnTokens.push(await argus.burnTokenList(i))
      } catch (_) {
        break
      }
    }
    assert(burnTokens.includes(core), 'CORE is not a burn token')
    const bps: any[] = []
    for (const t of burnTokens) bps.push((await argus.burnTokens(t)).bps)
    console.log(`Burn tokens: ${burnTokens.join(', ')} (bps ${bps.map((b) => b.toString()).join(', ')}), WETH ${weth}`)

    const latest = await web3.getBlock('latest')
    const now = ethers.BigNumber.from(latest.timestamp)
    const deadline = now.add(3600)
    const periodEnd = now.sub(86400)
    const price = (await argus.payTokens(NATIVE)).pnlPricePerPeriod
    const minOuts = burnTokens.map(() => ethers.BigNumber.from(1))
    const period = { periodType: 0, year: 2024, periodEnd }
    console.log(`Buyer ${buyerAddress}, period price ${ethers.utils.formatEther(price)} ETN`)

    // 1. Purchase
    const escrowBefore = await argus.escrowed(NATIVE)
    let receipt = await (await argus.purchasePnlPeriods(NATIVE, buyerAddress, [period], ZERO_NODE, { value: price })).wait()
    assert(findEvent(receipt, iface, 'PnlPeriodPurchased') !== null, 'PnlPeriodPurchased not emitted')
    assert((await argus.escrowed(NATIVE)).eq(escrowBefore.add(price)), 'escrow did not increase by the price')
    console.log('1. Purchase OK')

    // 2. Split the first purchase
    const burnedBefore = await argus.totalBurned(core)
    receipt = await (await argusOp.executeSplitForPeriod(NATIVE, price, minOuts, deadline)).wait()
    assert(findEvent(receipt, iface, 'PnlPeriodSplitExecuted') !== null, 'PnlPeriodSplitExecuted not emitted')
    assert((await argus.totalBurned(core)).gt(burnedBefore), 'CORE burn did not increase')
    console.log('2. Split OK')

    // 3. Purchase a second period and force the last burn token's slice to fail
    await (await argus.purchasePnlPeriods(NATIVE, buyerAddress, [period], ZERO_NODE, { value: price })).wait()
    const dev = price.mul(DEV_BPS).div(BPS)
    const pool = price.sub(dev)
    const failIndex = burnTokens.findIndex((t) => t.toLowerCase() !== core.toLowerCase())
    const failToken = burnTokens[failIndex]
    let expectedSlice = pool.mul(bps[failIndex]).div(BPS)
    if (failIndex === burnTokens.length - 1) {
      let allocated = ethers.BigNumber.from(0)
      for (let i = 0; i < burnTokens.length - 1; i++) allocated = allocated.add(pool.mul(bps[i]).div(BPS))
      expectedSlice = pool.sub(allocated)
    }
    const forcedMinOuts = burnTokens.map((_, i) =>
      i === failIndex ? ethers.utils.parseEther('1000000000') : ethers.BigNumber.from(1),
    )
    receipt = await (await argusOp.executeSplitForPeriod(NATIVE, price, forcedMinOuts, deadline)).wait()
    assert(findEvent(receipt, iface, 'BurnSliceFailed') !== null, 'BurnSliceFailed not emitted for the forced slice')
    const pending = await argus.pendingBurn(NATIVE, failToken)
    assert(pending.eq(expectedSlice), 'pending amount does not match the expected slice')
    console.log(`3. Forced failure recorded: ${ethers.utils.formatEther(pending)} ETN pending for ${failToken}`)

    // 4. Retry the failed slice with a real minimum
    await (await argusOp.retryPendingBurn(NATIVE, failToken, pending, 1, deadline)).wait()
    assert((await argus.pendingBurn(NATIVE, failToken)).isZero(), 'pending not cleared after retry')
    assert((await argus.pendingBurnByPayToken(NATIVE)).isZero(), 'pending total not cleared after retry')
    console.log('4. Retry OK')

    // 5. Refund a third period
    await (await argus.purchasePnlPeriods(NATIVE, buyerAddress, [period], ZERO_NODE, { value: price })).wait()
    const escrowBeforeRefund = await argus.escrowed(NATIVE)
    receipt = await (await argusOp.refundPnlPeriod(NATIVE, buyerAddress, price)).wait()
    assert(findEvent(receipt, iface, 'PnlPeriodRefunded') !== null, 'PnlPeriodRefunded not emitted')
    assert((await argus.escrowed(NATIVE)).eq(escrowBeforeRefund.sub(price)), 'escrow not reduced by refund')
    console.log('5. Refund OK')

    console.log('End-to-end checks passed.')
  } catch (e: any) {
    console.log(`Error: ${e.message}`)
  }
})()
