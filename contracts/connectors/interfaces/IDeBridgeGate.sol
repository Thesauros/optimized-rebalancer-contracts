// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The part of the deBridge gate the connector uses to send
///         authenticated messages (DMP).
interface IDeBridgeGate {
    /// @notice Contract that executes claimed messages on the destination
    ///         chain. It is read on every delivery, never cached, because
    ///         deBridge governance can replace it.
    function callProxy() external view returns (address);

    /// @notice Fixed fee in the native coin, used when the destination chain
    ///         has no fee of its own.
    function globalFixedNativeFee() external view returns (uint256);

    /// @notice Per-destination-chain settings. A zero `fixedNativeFee` means
    ///         the global fee applies.
    function getChainToConfig(
        uint256 chainId
    ) external view returns (uint256 fixedNativeFee, bool isSupported, uint16 transferFeeBps);

    /// @notice Sends `targetContractCalldata` to `targetContractAddress` on
    ///         `dstChainId`. The gate keeps its fixed fee from `msg.value`;
    ///         whatever is left becomes the reward of the account that claims
    ///         the message on the destination chain. The message is sent with
    ///         REVERT_IF_EXTERNAL_FAIL and PROXY_WITH_SENDER, so a failed
    ///         delivery can be retried and the receiver can read the sender.
    function sendMessage(
        uint256 dstChainId,
        bytes memory targetContractAddress,
        bytes memory targetContractCalldata
    ) external payable returns (bytes32 submissionId);
}
