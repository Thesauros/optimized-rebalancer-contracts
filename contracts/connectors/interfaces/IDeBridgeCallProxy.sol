// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Read side of the deBridge call proxy. Both values are set only for
///         the duration of a message execution and cleared afterwards.
interface IDeBridgeCallProxy {
    /// @notice deBridge chain id the executing message was sent from.
    function submissionChainIdFrom() external view returns (uint256);

    /// @notice Address that called the gate on the source chain, as raw bytes.
    function submissionNativeSender() external view returns (bytes memory);
}
