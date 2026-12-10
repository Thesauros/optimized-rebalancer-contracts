# Deployed contracts

The cross-chain vault as it runs in production: the Base hub and the Arbitrum and
Ethereum spokes. Nothing else is deployed from this folder; the standalone vaults
and every other network were removed from it on 2026-12-10 (see the last section).

Checked on-chain, read-only, on 2026-12-10 at Base block 68705004, Arbitrum block
532140264 and Ethereum block 26601917:

- every contract below has the runtime codehash its `crosschain.json` records;
- every proxy's ERC-1967 implementation slot holds the implementation listed;
- each `ChainAgent` names its `Strategy` and `Timelock` as listed, trusts the
  listed `CctpV2Adapter` and no longer trusts the adapter it replaced;
- each `Strategy.getProviders()` returns exactly the providers listed for its chain.

## Files

| Path | Content |
|---|---|
| `<network>/crosschain.json` | Cross-chain contracts, codehashes, creation transactions and upgrade history. Read by `ops/`, `deploy/crosschain/`, `scripts/` and the tests. |
| `<network>/<Name>Provider.json` | hardhat-deploy records of the Aave and Morpho V1 providers each `Strategy` reuses. `ops/test/registry.test.ts` checks `deploy/crosschain/registry.ts` against them. |
| `<network>/solcInputs/` | Compiler input those records reference. |

USDC, CCTP, Compound Comet, Fluid fToken and Morpho Vault V2 addresses are third-party
contracts; they are in `deploy/crosschain/registry.ts`.

## Governance

The deployment runs the `stand` profile: one EOA,
`0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`, deployed every contract and owns every
`ProxyAdmin` listed below (read on-chain on 2026-12-10), so proxy upgrades are not
behind the `Timelock`. Leaving the profile is `deploy/crosschain/06-rotate-governance.ts`.

## Base (hub, chain ID 8453)

| Contract | Address | Role |
|---|---|---|
| EpochVault | [`0x33c4F5Efc49DCEa72bfA8Fe62e5Cb7B3226d7cB6`](https://basescan.org/address/0x33c4F5Efc49DCEa72bfA8Fe62e5Cb7B3226d7cB6) | proxy; the vault users deposit into and redeem from |
| EpochVaultImplementation | [`0x8E5D91AF547D78Bc9A1036b41e255d129013539d`](https://basescan.org/address/0x8E5D91AF547D78Bc9A1036b41e255d129013539d) | implementation behind `EpochVault` |
| EpochVaultLogic | [`0xC7927d00ae87C95eA6f4b4046B9019a7174a6c0e`](https://basescan.org/address/0xC7927d00ae87C95eA6f4b4046B9019a7174a6c0e) | external library linked into the `EpochVault` implementation |
| TickAccountant | [`0xB45819B6844708915c5d7936A847186A6a078b27`](https://basescan.org/address/0xB45819B6844708915c5d7936A847186A6a078b27) | proxy; books the cross-chain NAV |
| TickAccountantImplementation | [`0x94d45d301aa89d426F5CF9c6cf5F773DCFFC2c5B`](https://basescan.org/address/0x94d45d301aa89d426F5CF9c6cf5F773DCFFC2c5B) | implementation behind `TickAccountant` |
| Strategy | [`0x4cBb4042F79e150F99D3Da4d666e10fdB0711F33`](https://basescan.org/address/0x4cBb4042F79e150F99D3Da4d666e10fdB0711F33) | proxy; this chain's `Rebalancer` strategy |
| StrategyImplementation | [`0x6909E3654B060f8D1507F4fE8c71B604cA79eb2D`](https://basescan.org/address/0x6909E3654B060f8D1507F4fE8c71B604cA79eb2D) | implementation behind `Strategy` |
| ChainAgent | [`0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83`](https://basescan.org/address/0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83) | proxy; sends and receives bridged USDC |
| ChainAgentImplementation | [`0x2DB50c1FB71fCCf3FfEEB1DbCF286C9B234395e2`](https://basescan.org/address/0x2DB50c1FB71fCCf3FfEEB1DbCF286C9B234395e2) | implementation behind `ChainAgent` |
| CctpV2Adapter | [`0x0b3c511505Cc83c315b8Cd951a5e3FfBF6ADcd96`](https://basescan.org/address/0x0b3c511505Cc83c315b8Cd951a5e3FfBF6ADcd96) | the one bridge adapter the `ChainAgent` trusts |
| Timelock | [`0x540cAab5492014084502c1dB6F15644eedCa87ee`](https://basescan.org/address/0x540cAab5492014084502c1dB6F15644eedCa87ee) | governance Timelock (`ChainAgent.getTimelock()`) |
| VaultFactory | [`0x29372842607fbff5E7Eee16baD228C11531871c1`](https://basescan.org/address/0x29372842607fbff5E7Eee16baD228C11531871c1) | created the `Strategy` proxy |
| ProviderManager | [`0xa84AE9d580B0A8a293Bf7B9d4B8eb8c6Ec358940`](https://basescan.org/address/0xa84AE9d580B0A8a293Bf7B9d4B8eb8c6Ec358940) | gives `CompoundV3Provider` its Comet |
| CompoundV3Provider | [`0xa408A565a34B72FD6091f24b7ad4A15dCd29038a`](https://basescan.org/address/0xa408A565a34B72FD6091f24b7ad4A15dCd29038a) | Strategy provider, Compound V3 |
| FluidProvider | [`0x7ca72c28Aec15c359cC1e9cFc3021519D02E1304`](https://basescan.org/address/0x7ca72c28Aec15c359cC1e9cFc3021519D02E1304) | Strategy provider, Fluid |
| GauntletPrimeV2MorphoProvider | [`0x23bbE424F1B621229c6A237F93D4234B646cf6e7`](https://basescan.org/address/0x23bbE424F1B621229c6A237F93D4234B646cf6e7) | Strategy provider, Morpho Vault V2 |
| AaveV3Provider | [`0xDDAA9700c0Da1020AE5dabC7AA0A0bb750DD317c`](https://basescan.org/address/0xDDAA9700c0Da1020AE5dabC7AA0A0bb750DD317c) | Strategy provider, reused from the standalone vault |
| GauntletCoreMorphoProvider | [`0x51B8BdCdA5E41893737C9C3A08f528C97fCc1b8b`](https://basescan.org/address/0x51B8BdCdA5E41893737C9C3A08f528C97fCc1b8b) | Strategy provider, reused from the standalone vault |
| SteakhouseHighYieldMorphoProvider | [`0x9c35b8a92Fc3a305712b9dD8a1C34310eA09C61c`](https://basescan.org/address/0x9c35b8a92Fc3a305712b9dD8a1C34310eA09C61c) | Strategy provider, reused from the standalone vault |
| SteakhousePrimeMorphoProvider | [`0xDDf2C1f8EAf567c084dEE07658Ed3906029395b1`](https://basescan.org/address/0xDDf2C1f8EAf567c084dEE07658Ed3906029395b1) | Strategy provider, reused from the standalone vault |
| ProxyAdmin of Strategy | [`0xDb00Ea4B591aA220bf97e16D4c965196EC223e0e`](https://basescan.org/address/0xDb00Ea4B591aA220bf97e16D4c965196EC223e0e) | upgrades `Strategy` |
| ProxyAdmin of ChainAgent | [`0xCA29C9C3b65848C3444F2f1F0D7FC9129C7719Bb`](https://basescan.org/address/0xCA29C9C3b65848C3444F2f1F0D7FC9129C7719Bb) | upgrades `ChainAgent` |
| ProxyAdmin of TickAccountant | [`0x118982ee9B8A461961b7ee9ED9eC17d2386Be02f`](https://basescan.org/address/0x118982ee9B8A461961b7ee9ED9eC17d2386Be02f) | upgrades `TickAccountant` |
| ProxyAdmin of EpochVault | [`0x068F9cf18AEd8687AA1b75069F5ED18735fe7452`](https://basescan.org/address/0x068F9cf18AEd8687AA1b75069F5ED18735fe7452) | upgrades `EpochVault` |

## Arbitrum One (spoke, chain ID 42161)

| Contract | Address | Role |
|---|---|---|
| Strategy | [`0xD211BfFAB29e60c17a2B406B3FAf3d0E29282B71`](https://arbiscan.io/address/0xD211BfFAB29e60c17a2B406B3FAf3d0E29282B71) | proxy; this chain's `Rebalancer` strategy |
| StrategyImplementation | [`0x84163d2d9CFfe0e53078C3Cd02ee3db1975117d5`](https://arbiscan.io/address/0x84163d2d9CFfe0e53078C3Cd02ee3db1975117d5) | implementation behind `Strategy` |
| ChainAgent | [`0x10DaB1A9BB794A53849D295fF08768345888Ddd9`](https://arbiscan.io/address/0x10DaB1A9BB794A53849D295fF08768345888Ddd9) | proxy; sends and receives bridged USDC |
| ChainAgentImplementation | [`0x95f8F4e77C97c42CAFD6740bf750188CeFA22674`](https://arbiscan.io/address/0x95f8F4e77C97c42CAFD6740bf750188CeFA22674) | implementation behind `ChainAgent` |
| CctpV2Adapter | [`0xDdE839B47BA90F596495A822F813ed0B56DF31c4`](https://arbiscan.io/address/0xDdE839B47BA90F596495A822F813ed0B56DF31c4) | the one bridge adapter the `ChainAgent` trusts |
| Timelock | [`0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948`](https://arbiscan.io/address/0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948) | governance Timelock (`ChainAgent.getTimelock()`) |
| VaultFactory | [`0x4325A7DdE71150CE10960c0b05e805a0040901f8`](https://arbiscan.io/address/0x4325A7DdE71150CE10960c0b05e805a0040901f8) | created the `Strategy` proxy |
| ProviderManager | [`0x0b47A0d3CD25C84D7E6b40030e9B05EC15C1B418`](https://arbiscan.io/address/0x0b47A0d3CD25C84D7E6b40030e9B05EC15C1B418) | gives `CompoundV3Provider` its Comet |
| CompoundV3Provider | [`0x9eE0a4d3d9f4172FEB7E518EBbd73AF9a5E16664`](https://arbiscan.io/address/0x9eE0a4d3d9f4172FEB7E518EBbd73AF9a5E16664) | Strategy provider, Compound V3 |
| AaveV3Provider | [`0xA34574Dae6284EDc7348C36A80242b92CFBd13A5`](https://arbiscan.io/address/0xA34574Dae6284EDc7348C36A80242b92CFBd13A5) | Strategy provider, reused from the standalone vault |
| GauntletCoreMorphoProvider | [`0xeB98d46937C537efF376361536D58d78c57c40d7`](https://arbiscan.io/address/0xeB98d46937C537efF376361536D58d78c57c40d7) | Strategy provider, reused from the standalone vault |
| SteakhouseHighYieldMorphoProvider | [`0x6240402d3Cb33777D4E5E6B5791bC8518AEb8B99`](https://arbiscan.io/address/0x6240402d3Cb33777D4E5E6B5791bC8518AEb8B99) | Strategy provider, reused from the standalone vault |
| SteakhousePrimeMorphoProvider | [`0x0D9FD60E25b0C3b2416D46F7dd311b0ED6743484`](https://arbiscan.io/address/0x0D9FD60E25b0C3b2416D46F7dd311b0ED6743484) | Strategy provider, reused from the standalone vault |
| ProxyAdmin of Strategy | [`0x1565857f8bfF76F1452e32d479D174b55DFc2bBe`](https://arbiscan.io/address/0x1565857f8bfF76F1452e32d479D174b55DFc2bBe) | upgrades `Strategy` |
| ProxyAdmin of ChainAgent | [`0x7703Fe691a568E3525980BB4Df94193BD6Ff624d`](https://arbiscan.io/address/0x7703Fe691a568E3525980BB4Df94193BD6Ff624d) | upgrades `ChainAgent` |

## Ethereum (spoke, chain ID 1)

| Contract | Address | Role |
|---|---|---|
| Strategy | [`0x5Df36C0094B5b55dc01D34ee73C9EA26E923732b`](https://etherscan.io/address/0x5Df36C0094B5b55dc01D34ee73C9EA26E923732b) | proxy; this chain's `Rebalancer` strategy |
| StrategyImplementation | [`0x24949dE018d662CD690f87012500a47E142EC9dB`](https://etherscan.io/address/0x24949dE018d662CD690f87012500a47E142EC9dB) | implementation behind `Strategy` |
| ChainAgent | [`0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4`](https://etherscan.io/address/0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4) | proxy; sends and receives bridged USDC |
| ChainAgentImplementation | [`0xb7252601F1496580Cca22d9c7128342A09a68a0E`](https://etherscan.io/address/0xb7252601F1496580Cca22d9c7128342A09a68a0E) | implementation behind `ChainAgent` |
| CctpV2Adapter | [`0x0B0e399020eD23e7e1C69B86eE617365865F5d85`](https://etherscan.io/address/0x0B0e399020eD23e7e1C69B86eE617365865F5d85) | the one bridge adapter the `ChainAgent` trusts |
| Timelock | [`0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc`](https://etherscan.io/address/0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc) | governance Timelock (`ChainAgent.getTimelock()`) |
| VaultFactory | [`0xaFD923cc87EA625916BEa07743e5E73B75ABD91e`](https://etherscan.io/address/0xaFD923cc87EA625916BEa07743e5E73B75ABD91e) | created the `Strategy` proxy |
| ProviderManager | [`0x2a8b5c1d089c224ddaBA3a1D7C00c2788642D80E`](https://etherscan.io/address/0x2a8b5c1d089c224ddaBA3a1D7C00c2788642D80E) | gives `CompoundV3Provider` its Comet |
| CompoundV3Provider | [`0xE3c28C1Cd740c8CD530677337de0b7C082824711`](https://etherscan.io/address/0xE3c28C1Cd740c8CD530677337de0b7C082824711) | Strategy provider, Compound V3 |
| FluidProvider | [`0x386b6872358981f199BF23f12c369dB26a5F2869`](https://etherscan.io/address/0x386b6872358981f199BF23f12c369dB26a5F2869) | Strategy provider, Fluid |
| GauntletPrimeV2MorphoProvider | [`0xf5d2233f63eB5f0e599C1C927880DaDd1c20837e`](https://etherscan.io/address/0xf5d2233f63eB5f0e599C1C927880DaDd1c20837e) | Strategy provider, Morpho Vault V2 |
| SteakhouseMorphoProvider | [`0x4C7e55689aCcC42562E113e04c3BDe1B2eb76622`](https://etherscan.io/address/0x4C7e55689aCcC42562E113e04c3BDe1B2eb76622) | Strategy provider, reused from the standalone vault |
| GauntletPrimeMorphoProvider | [`0xBC64abbCa87289746f2B01C8ab02A78c9fC92B89`](https://etherscan.io/address/0xBC64abbCa87289746f2B01C8ab02A78c9fC92B89) | Strategy provider, reused from the standalone vault |
| SmokehouseMorphoProvider | [`0x2fe36048F394A0732E8F28C43DbF351F0253C6E5`](https://etherscan.io/address/0x2fe36048F394A0732E8F28C43DbF351F0253C6E5) | Strategy provider, reused from the standalone vault |
| AaveV3Provider | [`0x107DA8Bd8a6DBaB9823E316e10abCDaC4d4D6941`](https://etherscan.io/address/0x107DA8Bd8a6DBaB9823E316e10abCDaC4d4D6941) | Strategy provider, reused from the standalone vault |
| ProxyAdmin of Strategy | [`0xA3636A4c1D3Ac6D8655b099FD727c1CD0dA2D535`](https://etherscan.io/address/0xA3636A4c1D3Ac6D8655b099FD727c1CD0dA2D535) | upgrades `Strategy` |
| ProxyAdmin of ChainAgent | [`0xD8D8134dFE04D5864E6F39840851c3e0C4E095fC`](https://etherscan.io/address/0xD8D8134dFE04D5864E6F39840851c3e0C4E095fC) | upgrades `ChainAgent` |

## Removed on 2026-12-10

Still readable at commit `725e983`:

- the standalone single-chain vaults (`USDCRebalancerProxy`, its implementation,
  `Timelock`, `ProviderManager`, `CompoundV3Provider` and, on Ethereum, `VaultFactory`)
  on Base, Arbitrum and Ethereum, and the whole `plasma/` and `monad/` folders. On
  2026-12-10 each of the five vaults held about 1 USDC (`totalAssets` 1.008-1.016 USDC);
- `plans/`: the executed plan bundles of the C-01 adapter replacement and the route
  limits, which `changes/` cites by path, and the `gauntlet-v2-2026-10-25` draft for
  the standalone vaults, never executed;
- compiler inputs no remaining record references.

The reused providers above are the standalone vaults' own provider contracts, so
they stay. Monad is in `deploy/crosschain/registry.ts` as a spoke that is not
deployed; its phase 1 has to restore `monad/AaveV3Provider.json` from that commit.
