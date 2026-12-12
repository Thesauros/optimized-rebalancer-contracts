// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice The part of deBridge DlnSource (v1.8.0) the connector uses.
interface IDlnSource {
    struct OrderCreation {
        address giveTokenAddress;
        uint256 giveAmount;
        bytes takeTokenAddress;
        uint256 takeAmount;
        uint256 takeChainId;
        bytes receiverDst;
        address givePatchAuthoritySrc;
        bytes orderAuthorityAddressDst;
        bytes allowedTakerDst;
        bytes externalCall;
        bytes allowedCancelBeneficiarySrc;
    }

    /// @notice Fixed fee in the native coin. `createOrder` reverts unless
    ///         `msg.value` equals it exactly for a token order.
    function globalFixedNativeFee() external view returns (uint88);

    /// @notice Creates an order and pulls `giveAmount` from the caller. The
    ///         protocol fee is taken out of the give amount.
    function createOrder(
        OrderCreation calldata orderCreation,
        bytes calldata affiliateFee,
        uint32 referralCode,
        bytes calldata permitEnvelope
    ) external payable returns (bytes32 orderId);

    /// @notice State of an order on its source chain. `status`: 0 not set,
    ///         1 created, 2 unlocked by the taker, 3 cancelled and refunded.
    function giveOrders(
        bytes32 orderId
    )
        external
        view
        returns (
            uint8 status,
            uint160 giveTokenAddress,
            uint88 nativeFixFee,
            uint48 takeChainId,
            uint208 percentFee,
            uint256 giveAmount,
            address affiliateBeneficiary,
            uint256 affiliateAmount
        );
}
