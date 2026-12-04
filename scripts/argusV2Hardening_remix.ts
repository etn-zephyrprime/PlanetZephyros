// ArgusV2 hardening checks for Remix: upgrade storage preservation, re-entrancy, and fee-on-transfer rejection.
// Mirrors tests/ArgusV2.hardening.test.js, which needs Hardhat.
//
// Before running:
//  1. In Remix, compile with 0.8.24, optimization (200 runs), viaIR enabled, EVM version london:
//     contracts/premium/ArgusV2.sol, ArgusV2Proxy.sol, mocks/ArgusV2Upgraded.sol,
//     mocks/ReentrantCaller.sol and mocks/FeeOnTransferERC20.sol.
//  2. In "Deploy & Run Transactions", set Environment to "Remix VM" (funded test accounts).
//  3. Right click this file in the file explorer -> "Run". Results print to the terminal.

import { ethers } from 'ethers'
import { deploy } from './ethers-lib'

const NATIVE: string = ethers.constants.AddressZero
const ZERO_NODE: string = ethers.constants.HashZero
const MAX_UINT: any = ethers.constants.MaxUint256

const E = (n: string) => ethers.utils.parseEther(n)
const period = (periodEnd = 1) => ({ periodType: 0, year: 2025, periodEnd })

let passed = 0
let failed = 0

const check = (name: string, ok: boolean, detail: string = '') => {
  if (ok) {
    passed++
    console.log(`PASS ${name}`)
  } else {
    failed++
    console.log(`FAIL ${name} ${detail}`)
  }
}

const expectRevert = async (name: string, action: () => Promise<any>, reason: string) => {
  try {
    const tx = await action()
    await tx.wait()
    check(name, false, 'did not revert')
  } catch (e: any) {
    check(name, String(e.message).includes(reason), String(e.message).slice(0, 200))
  }
}

// Decodes a revert reason from raw returndata (Error(string)).
const revertReason = (data: string): string =>
  ethers.utils.defaultAbiCoder.decode(['string'], ethers.utils.hexDataSlice(data, 4))[0]

const deployArgus = async () => {
  const implementation = await deploy('ArgusV2', [])
  const owner: string = await implementation.signer.getAddress()
  const initData = implementation.interface.encodeFunctionData('initialize', [owner, owner, owner])
  const proxy = await deploy('ArgusV2Proxy', [implementation.address, initData])
  const argus = new ethers.Contract(proxy.address, implementation.interface, implementation.signer)
  await (await argus.setPayToken(NATIVE, true, E('1'), E('2'), E('10'))).wait()
  return { argus, owner, signer: implementation.signer }
}

;(async () => {
  try {
    console.log('--- upgrade storage preservation ---')
    {
      const { argus, owner } = await deployArgus()
      await (await argus.purchasePnlPeriods(NATIVE, owner, [period()], ZERO_NODE, { value: E('10') })).wait()

      const upgraded = await deploy('ArgusV2Upgraded', [])
      await (await argus.upgradeToAndCall(upgraded.address, '0x')).wait()
      const asUpgraded = new ethers.Contract(argus.address, upgraded.interface, argus.signer)

      check('escrow survives upgrade', (await asUpgraded.escrowed(NATIVE)).eq(E('10')))
      check('operator survives upgrade', (await asUpgraded.operator()) === owner)
      check('pay token price survives upgrade', (await asUpgraded.payTokens(NATIVE)).pnlPricePerPeriod.eq(E('10')))
      check('owner survives upgrade', (await asUpgraded.owner()) === owner)
      check('new variable starts at zero', (await asUpgraded.newVar()).eq(0))
      await (await asUpgraded.setNewVar(7)).wait()
      check('new variable is writable', (await asUpgraded.newVar()).eq(7))
    }

    console.log('--- re-entrancy ---')
    {
      const { argus } = await deployArgus()
      const caller = await deploy('ReentrantCaller', [])
      const reentry = argus.interface.encodeFunctionData('purchasePnlPeriods', [
        NATIVE,
        caller.address,
        [period()],
        ZERO_NODE,
      ])
      // Overpays by 10 so the refund hook fires while the outer purchase is still in progress.
      await (await caller.buy(argus.address, [period()], reentry, { value: E('20') })).wait()
      check('purchase hook re-entry reverted', (await caller.reentryOk()) === false)
      check(
        'purchase hook re-entry reason is Reentrant call',
        revertReason(await caller.reentryData()) === 'Reentrant call',
      )
      check('purchase escrow not double-counted', (await argus.escrowed(NATIVE)).eq(E('10')))

      const refundCaller = await deploy('ReentrantCaller', [])
      await (await argus.setOperator(refundCaller.address)).wait()
      const reentryRefund = argus.interface.encodeFunctionData('refundPnlPeriod', [
        NATIVE,
        refundCaller.address,
        '1',
      ])
      await (await refundCaller.refund(argus.address, E('10'), reentryRefund)).wait()
      check('refund hook re-entry reverted', (await refundCaller.reentryOk()) === false)
      check(
        'refund hook re-entry reason is Reentrant call',
        revertReason(await refundCaller.reentryData()) === 'Reentrant call',
      )
      check('refund escrow fully released', (await argus.escrowed(NATIVE)).eq(0))
    }

    console.log('--- fee-on-transfer tokens ---')
    {
      const { argus, owner } = await deployArgus()
      const fot = await deploy('FeeOnTransferERC20', [])
      await (await argus.setPayToken(fot.address, true, E('1'), E('2'), E('10'))).wait()
      await (await fot.mint(owner, E('100'))).wait()
      await (await fot.approve(argus.address, MAX_UINT)).wait()
      await expectRevert(
        'fee-on-transfer payment rejected',
        () => argus.purchasePnlPeriods(fot.address, owner, [period()], ZERO_NODE),
        'Short ERC20 transfer',
      )
      check('fee-on-transfer escrow is zero', (await argus.escrowed(fot.address)).eq(0))
    }

    console.log(`Passed: ${passed}  Failed: ${failed}`)
  } catch (e: any) {
    console.log(`Error: ${e.message}`)
  }
})()
