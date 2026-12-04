// Deploys ArgusV2 (UUPS proxy) and applies the agreed configuration, using Remix's injected provider.
// Same flow and config as scripts/deployArgusV2.js.
//
// Before running:
//  1. In Remix, compile contracts/premium/ArgusV2.sol and contracts/premium/ArgusV2Proxy.sol with:
//       Solidity: 0.8.24, optimization enabled (200 runs), EVM Version: london, viaIR enabled.
//     London, not cancun: Electroneum's EVM does not support PUSH0/MCOPY (see hardhat.config.js).
//     If USE_MOCKS is true, also compile contracts/subnames/mocks/MockCoreToken.sol,
//     contracts/subnames/mocks/MockERC20.sol and contracts/premium/mocks/MockUniswapV2Router.sol.
//  2. In "Deploy & Run Transactions", set Environment to "Injected Provider - MetaMask", connected to
//     Electroneum Testnet (chain id 5201420) for testing or Electroneum Mainnet (chain id 52014).
//  3. Right click this file in the file explorer -> "Run".
//
// Ownership is handed to OWNER at the end. Verify the implementation and the proxy on the block
// explorer with Remix's contract verification plugin, or the explorer's own verify page.

import { ethers } from 'ethers'
import { deploy } from './ethers-lib'

const USE_MOCKS: boolean = true // true = testnet mocks for CORE, CLUB, WETH and the router. false = mainnet addresses below.

const OWNER: string = '0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099'
const OPERATOR: string = '0xa48Bc549a329EEd01E491C7CD950857A8ae56E73'
const SPLIT_DESTINATION: string = '0x3Fd2e5B4AC0efF6DFDF2446abddAB3f66B425099'

const CORE_DISCOUNT_BPS: number = 2000
const NATIVE_MONTHLY: string = '2500' // ETN
const NATIVE_ANNUAL: string = '15000' // ETN
const NATIVE_PNL: string = '10000' // ETN
// 1 ETN = 0.15267 CORE, so CORE prices are ETN prices * 15267 / 100000
const CORE_RATIO_NUM: number = 15267
const CORE_RATIO_DEN: number = 100000

const BURN_BPS: number[] = [5000, 5000]
const BURN_METHODS: number[] = [0, 1] // 0 = BURN_FUNCTION (CORE), 1 = DEAD_ADDRESS (CLUB)

const MAINNET_CORE: string = '0x309B916b3A90cb3E071697Ea9680e9217A30066f'
const MAINNET_ROUTER: string = '0x072D4706f9A383D5608BD14B09b41683cb95fFd7'
const MAINNET_CLUB: string = '0xC9FC4AB00911793D99b5c7Bd01f01203C21D4131'

const ZERO_ADDRESS: string = ethers.constants.AddressZero

const waitTx = async (tx: any) => {
  await (await tx).wait()
}

const toCore = (etn: string) =>
  ethers.utils.parseEther(etn).mul(CORE_RATIO_NUM).div(CORE_RATIO_DEN)

;(async () => {
  try {
    if (OWNER === ZERO_ADDRESS || OPERATOR === ZERO_ADDRESS || SPLIT_DESTINATION === ZERO_ADDRESS) {
      throw new Error('Set OWNER, OPERATOR and SPLIT_DESTINATION at the top of this script before running.')
    }

    let core: string = MAINNET_CORE
    let club: string = MAINNET_CLUB
    let router: string = MAINNET_ROUTER

    if (USE_MOCKS) {
      const coreMock = await deploy('MockCoreToken', [])
      const weth = await deploy('MockERC20', ['WETH', 'WETH'])
      const clubMock = await deploy('MockERC20', ['CLUB', 'CLUB'])
      const routerMock = await deploy('MockUniswapV2Router', [weth.address, 2])
      await waitTx(coreMock.mint(routerMock.address, ethers.utils.parseEther('1000000')))
      await waitTx(clubMock.mint(routerMock.address, ethers.utils.parseEther('1000000')))
      core = coreMock.address
      club = clubMock.address
      router = routerMock.address
      console.log(`Mocks: CORE ${core}, CLUB ${club}, router ${router}`)
    }

    // The deployer is the initial owner so it can configure. Ownership moves to OWNER at the end.
    const implementation = await deploy('ArgusV2', [])
    console.log(`Implementation: ${implementation.address}`)

    const initArgs = [await implementation.signer.getAddress(), OPERATOR, SPLIT_DESTINATION]
    const initData = implementation.interface.encodeFunctionData('initialize', initArgs)
    const proxyContract = await deploy('ArgusV2Proxy', [implementation.address, initData])
    console.log(`Proxy: ${proxyContract.address}`)
    console.log(`Proxy verification args: implementation ${implementation.address}, initData ${initData}`)

    const argus = new ethers.Contract(proxyContract.address, implementation.interface, proxyContract.signer)
    const weth: string = await new ethers.Contract(
      router,
      ['function WETH() view returns (address)'],
      proxyContract.signer,
    ).WETH()

    await waitTx(argus.setSwapRouter(router))
    await waitTx(argus.setCoreToken(core))
    await waitTx(argus.setCoreDiscountBps(CORE_DISCOUNT_BPS))
    await waitTx(
      argus.setPayToken(
        ZERO_ADDRESS,
        true,
        ethers.utils.parseEther(NATIVE_MONTHLY),
        ethers.utils.parseEther(NATIVE_ANNUAL),
        ethers.utils.parseEther(NATIVE_PNL),
      ),
    )
    await waitTx(
      argus.setPayToken(
        core,
        true,
        toCore(NATIVE_MONTHLY),
        toCore(NATIVE_ANNUAL),
        toCore(NATIVE_PNL),
      ),
    )
    await waitTx(argus.setBurnTokens([core, club], BURN_BPS, BURN_METHODS))
    await waitTx(argus.setSwapPath(ZERO_ADDRESS, core, [weth, core]))
    await waitTx(argus.setSwapPath(ZERO_ADDRESS, club, [weth, club]))
    await waitTx(argus.setSwapPath(core, club, [core, club]))
    console.log('Configuration applied.')

    const deployerAddress = await implementation.signer.getAddress()
    if (deployerAddress.toLowerCase() !== OWNER.toLowerCase()) {
      await waitTx(argus.transferOwnership(OWNER))
      console.log(`Ownership transferred to ${OWNER}.`)
    }

    console.log('Done. Verify the implementation and proxy on the block explorer.')
  } catch (e: any) {
    console.log(e.message)
  }
})()
