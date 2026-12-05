// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {IEpochVault} from "../../tick/interfaces/IEpochVault.sol";

/// @notice The EpochVault surface the TRON connector uses. The connector is an
///         ordinary depositor and share holder; it has no role in the vault.
interface IConnectorVault is IEpochVault {
    function asset() external view returns (address);

    function decimals() external view returns (uint8);

    function balanceOf(address account) external view returns (uint256);

    function currentEpoch() external view returns (uint64);

    function getRequest(uint256 requestId) external view returns (Request memory);

    function getEpoch(uint64 epochId) external view returns (Epoch memory);

    function requestDeposit(uint256 assets, address receiver) external returns (uint256 requestId);

    function requestRedeem(
        uint256 shares,
        address receiver,
        address owner
    ) external returns (uint256 requestId);

    function cancel(uint256 requestId) external;

    function claim(uint256 requestId) external returns (uint256 amountOut);
}
