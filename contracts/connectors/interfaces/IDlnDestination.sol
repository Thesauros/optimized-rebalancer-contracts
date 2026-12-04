// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The part of deBridge DlnDestination (v1.7.1) the connector uses.
interface IDlnDestination {
    struct Order {
        uint64 makerOrderNonce;
        bytes makerSrc;
        uint256 giveChainId;
        bytes giveTokenAddress;
        uint256 giveAmount;
        uint256 takeChainId;
        bytes takeTokenAddress;
        uint256 takeAmount;
        bytes receiverDst;
        bytes givePatchAuthoritySrc;
        bytes orderAuthorityAddressDst;
        bytes allowedTakerDst;
        bytes allowedCancelBeneficiarySrc;
        bytes externalCall;
    }

    /// @notice Cancels an order that has not been fulfilled and asks the
    ///         source chain to refund it. Only the order's
    ///         `orderAuthorityAddressDst` may call it, and the refund can only
    ///         go to the order's `allowedCancelBeneficiarySrc` when one is set.
    ///         `msg.value` pays the gate fee plus `executionFee`.
    function sendEvmOrderCancel(
        Order memory order,
        address cancelBeneficiary,
        uint256 executionFee
    ) external payable;

    function getOrderId(Order memory order) external pure returns (bytes32);
}
