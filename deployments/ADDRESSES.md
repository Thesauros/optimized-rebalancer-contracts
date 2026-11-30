# Deployed Contracts

## Base

| Contract | Address |
|---|---|
| AaveV3Provider | `0xDDAA9700c0Da1020AE5dabC7AA0A0bb750DD317c` |
| CompoundV3Provider | `0x7EbD3E69954f0Af98Adbfe80B8f28c0B82B3b74C` |
| GauntletCoreMorphoProvider | `0x51B8BdCdA5E41893737C9C3A08f528C97fCc1b8b` |
| ProviderManager | `0x633c0D91BBD2d3F3DEF62d784c7d2bfd46487b05` |
| SteakhouseHighYieldMorphoProvider | `0x9c35b8a92Fc3a305712b9dD8a1C34310eA09C61c` |
| SteakhousePrimeMorphoProvider | `0xDDf2C1f8EAf567c084dEE07658Ed3906029395b1` |
| Timelock | `0xb2b1A0c173549A498859822f20Da68be1bEA593D` |
| USDCRebalancerImplementation | `0xd4aC8Bcec0790ADDa563dB1B35c072B485fE2708` |
| vault(USDCRebalancerProxy) | `0x3C7739173cca612B6394EE57131458185A5beC44` |

## Arbitrum

| Contract | Address |
|---|---|
| AaveV3Provider | `0xA34574Dae6284EDc7348C36A80242b92CFBd13A5` |
| CompoundV3Provider | `0xD5209C39b3ca78a3eF952c311a29326e7f316E67` |
| GauntletCoreMorphoProvider | `0xeB98d46937C537efF376361536D58d78c57c40d7` |
| ProviderManager | `0x37C900930013D0f8766cCe006a867493B54fAa4c` |
| SteakhouseHighYieldMorphoProvider | `0x6240402d3Cb33777D4E5E6B5791bC8518AEb8B99` |
| SteakhousePrimeMorphoProvider | `0x0D9FD60E25b0C3b2416D46F7dd311b0ED6743484` |
| Timelock | `0x694C38fb29fd14dECbBe11A15009aC7e728A686D` |
| USDCRebalancerImplementation | `0xEd3296117dAAa46FE4Cf94036bb42EE86100F8c7` |
| vault(USDCRebalancerProxy) | `0x4E5c0A4C11d713002D74bA43a458efc31bc76378` |

## Plasma

| Contract | Address |
|---|---|
| AaveV3Provider | `0x27a1c09eb8D7536A76010c14deA14e3fD5C828B5` |
| ProviderManager | `0x40F1fBf6a92155a6D321c09936234BFEb9Ec4760` |
| Timelock | `0xE1Cfb1BDb3901dcEe9F21146c1F299c775d9B65C` |
| USDCRebalancerImplementation | `0x4382190FDbf4befA016Ea412f34eb54593312aD5` |
| vault(USDCRebalancerProxy) | `0x2Ed9B7fB6Bbe0920145B2a79c18C3f7cFCAE3C99` |

## Monad

| Contract | Address |
|---|---|
| AaveV3Provider | `0xAeEcf7F780e88B155df330434Ef29b2B077024e0` |
| ProviderManager | `0x0c5cEd804488E4AbdE6B809164e72cc0F91896b5` |
| Timelock | `0x30dC35B78a401Fd0227C229ADF6d0F5097358EF9` |
| USDCRebalancerImplementation | `0x44eC9D49196749Cf647339350d381302af4a3d60` |
| vault(USDCRebalancerProxy) | `0x40F1fBf6a92155a6D321c09936234BFEb9Ec4760` |

## Ethereum cross-chain spoke

The stand uses Ethereum mainnet (chain ID 1) as a spoke. Deposits and redemptions go through the Base EpochVault. CCTP connects the Ethereum and Base agents in both directions.

| Contract | Ethereum mainnet address |
|---|---|
| ChainAgent proxy | [`0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4`](https://etherscan.io/address/0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4) |
| CCTP V2 adapter | [`0x658E4caD1DF8B47676D423Ff0a5cBb4D25e6b8D4`](https://etherscan.io/address/0x658E4caD1DF8B47676D423Ff0a5cBb4D25e6b8D4) |
| Strategy proxy | [`0x5Df36C0094B5b55dc01D34ee73C9EA26E923732b`](https://etherscan.io/address/0x5Df36C0094B5b55dc01D34ee73C9EA26E923732b) |
| Timelock | [`0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc`](https://etherscan.io/address/0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc) |

The [deployment manifest](mainnet/crosschain.json) lists the contracts, runtime hashes and creation transactions. The [activation record](../changes/ts-419-ethereum-crosschain-spoke/mainnet-activation.json) includes the Base and Arbitrum governance transactions and the first independently verified three-chain NAV observed during this release.

## Ethereum standalone vault

Deployed 2026-09-21 from `dev` @ `b0066f1` (v0.9.3 plus the 25% performance fee
cap). The proxy was created and initialized in a single transaction by
`VaultFactory`, so there was never an uninitialized proxy on chain. Total cost
13.26M gas / 0.005904 ETH. All eleven contracts are verified on Etherscan.

| Contract | Address |
|---|---|
| AaveV3Provider | `0x107DA8Bd8a6DBaB9823E316e10abCDaC4d4D6941` |
| CompoundV3Provider | `0x902F8Ba5872A15d84193A5DEbf8A74d90BEF08e7` |
| GauntletPrimeMorphoProvider | `0xBC64abbCa87289746f2B01C8ab02A78c9fC92B89` |
| ProviderManager | `0xDDce69b66E9DD56c506918Dd347f32A78002C7b6` |
| ProxyAdmin | `0xc7A782F99b55B41AfcE64b562691e49C4A3c9e37` |
| SmokehouseMorphoProvider | `0x2fe36048F394A0732E8F28C43DbF351F0253C6E5` |
| SteakhouseMorphoProvider | `0x4C7e55689aCcC42562E113e04c3BDe1B2eb76622` |
| Timelock | `0xB7d7e747b583bDE56f5277a6E4820Cfec7e0f587` |
| USDCRebalancerImplementation | `0x048C31D6ED2e4f04ADadB4F61116Ae3971EC7547` |
| VaultFactory | `0xb8637850cd66EC9E72058d7fEBb89e146a59b307` |
| vault(USDCRebalancerProxy) | `0xc3156Da39EeEa9De80F1d74b497C0E4A7030Aae3` |

`ProxyAdmin` has no `deployments/mainnet/*.json` record because `VaultFactory`
creates it inside `deployAndInitialize`; read it from the ERC-1967 admin slot of
the proxy. Its owner, the vault `ADMIN_ROLE`, the vault treasury, and the owner
of both `Timelock` and `ProviderManager` are all the deployer EOA
`0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D` — a deliberate interim state, to be
repointed once the partner's treasury address is available. Fees launched at 0/0
against caps of 5% management and 25% performance.

An earlier generation at `0x839E57080C18195D8D343a02c2f623b5916f7383` is still
live on this chain under the identical `Thesauros USDC Vault` / `tUSDC` name and
symbol, reporting 9.197858 USDC of total assets, of which 2.991022 tUSDC sit
with addresses other than the deployer and the seed. Select Ethereum contracts
by address, never by name or symbol.

Addresses are stored per contract in `deployments/<network>/<Contract>.json` (field `address`, plus ABI and constructor `args`).