// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Entry point the deBridge hook executor calls on the EVM connector
///         when a TRON deposit order is fulfilled.
interface ITronDepositHook {
    function onDeposit(
        bytes32 ref,
        address receiver,
        uint64 deadline
    ) external returns (uint256 depositId);
}

/**
 * @title ConnectorCodec
 * @notice Wire formats shared by the TRON gateway and the EVM connector:
 *         the authenticated messages and the deBridge DLN hook that carries a
 *         deposit. Both contracts compile this file, so the two sides cannot
 *         disagree on an encoding.
 */
library ConnectorCodec {
    uint8 internal constant VERSION = 3;

    uint8 internal constant TYPE_DEPOSIT_ACK = 1;
    uint8 internal constant TYPE_REDEEM = 2;
    uint8 internal constant TYPE_PAYOUT_UPDATE = 3;

    /// @dev Upper bound on deposits acknowledged by one message, to keep the
    ///      delivery on TRON within a predictable energy budget.
    uint256 internal constant MAX_ACK_BATCH = 16;

    /// @dev Version byte deBridge requires in front of an external call envelope.
    uint8 internal constant DLN_ENVELOPE_VERSION = 1;

    /// @notice EVM -> TRON. Shares minted for one deposit.
    struct DepositAck {
        bytes32 ref;
        address receiver;
        uint256 shares;
    }

    /// @notice TRON -> EVM. `shares` were burned on TRON and must be redeemed.
    struct Redeem {
        uint256 redeemId;
        address owner;
        address receiver;
        uint256 shares;
        uint256 minAssetsOut;
    }

    /// @notice TRON -> EVM. `sender` asks to change where and on what terms a
    ///         payout is delivered. The connector applies it only if `sender`
    ///         controls the payout.
    struct PayoutUpdate {
        uint256 payoutId;
        address sender;
        uint64 seq;
        bool toBase;
        address receiver;
        uint256 minAssetsOut;
    }

    /// @dev deBridge `ExternalCallEnvelopV1`.
    struct ExternalCallEnvelopeV1 {
        address fallbackAddress;
        address executorAddress;
        uint160 executionFee;
        bool allowDelayedExecution;
        bool requireSuccessfulExecution;
        bytes payload;
    }

    /// @dev deBridge `ExternalCallPayload`, consumed by the default executor.
    struct ExternalCallPayload {
        address to;
        uint32 txGas;
        bytes callData;
    }

    error InvalidMessage();
    error InvalidHook();

    function messageType(bytes calldata payload) internal pure returns (uint8 kind) {
        if (payload.length < 64) revert InvalidMessage();
        uint8 version;
        (version, kind) = abi.decode(payload[:64], (uint8, uint8));
        if (version != VERSION) revert InvalidMessage();
    }

    function encodeDepositAcks(DepositAck[] memory acks) internal pure returns (bytes memory) {
        return abi.encode(VERSION, TYPE_DEPOSIT_ACK, acks);
    }

    function decodeDepositAcks(
        bytes calldata payload
    ) internal pure returns (DepositAck[] memory acks) {
        uint8 version;
        uint8 kind;
        (version, kind, acks) = abi.decode(payload, (uint8, uint8, DepositAck[]));
        _validate(version, kind, TYPE_DEPOSIT_ACK);
        if (acks.length == 0 || acks.length > MAX_ACK_BATCH) revert InvalidMessage();
    }

    function encodeRedeem(Redeem memory message) internal pure returns (bytes memory) {
        return abi.encode(VERSION, TYPE_REDEEM, message);
    }

    function decodeRedeem(bytes calldata payload) internal pure returns (Redeem memory message) {
        uint8 version;
        uint8 kind;
        (version, kind, message) = abi.decode(payload, (uint8, uint8, Redeem));
        _validate(version, kind, TYPE_REDEEM);
    }

    function encodePayoutUpdate(PayoutUpdate memory message) internal pure returns (bytes memory) {
        return abi.encode(VERSION, TYPE_PAYOUT_UPDATE, message);
    }

    function decodePayoutUpdate(
        bytes calldata payload
    ) internal pure returns (PayoutUpdate memory message) {
        uint8 version;
        uint8 kind;
        (version, kind, message) = abi.decode(payload, (uint8, uint8, PayoutUpdate));
        _validate(version, kind, TYPE_PAYOUT_UPDATE);
    }

    /**
     * @notice The `externalCall` field of a deposit order: on fulfilment the
     *         default deBridge executor approves `connector` for the delivered
     *         tokens and calls `onDeposit(ref, receiver, deadline)` on it.
     * @dev The layout is `uint8(1) ++ abi.encode(envelope)`; deBridge reads the
     *      first byte as the envelope version and rejects anything else. With
     *      `requireSuccessfulExecution` a reverting hook reverts the whole
     *      fulfilment, and with delayed execution forbidden the money cannot
     *      be parked in deBridge's adapter either, so an order is delivered
     *      into the vault queue or stays open and can be cancelled. The hook
     *      takes everything that was delivered, so `fallbackAddress` receives
     *      nothing; it is set to the receiver, which for an ordinary TRON
     *      account is the same key's address on the EVM chain.
     */
    function depositHook(
        address connector,
        uint32 txGas,
        bytes32 ref,
        address receiver,
        uint64 deadline
    ) internal pure returns (bytes memory) {
        bytes memory payload = abi.encode(
            ExternalCallPayload({
                to: connector,
                txGas: txGas,
                callData: abi.encodeCall(ITronDepositHook.onDeposit, (ref, receiver, deadline))
            })
        );
        return
            abi.encodePacked(
                DLN_ENVELOPE_VERSION,
                abi.encode(
                    ExternalCallEnvelopeV1({
                        fallbackAddress: receiver,
                        executorAddress: address(0),
                        executionFee: 0,
                        allowDelayedExecution: false,
                        requireSuccessfulExecution: true,
                        payload: payload
                    })
                )
            );
    }

    /**
     * @notice Reads the deposit a hook carries. Reverts unless `externalCall`
     *         is a version 1 envelope whose call is exactly
     *         `connector.onDeposit(ref, receiver, deadline)`.
     * @dev The hook is read rather than rebuilt and compared, so an order
     *      made by other tooling, such as the deBridge API, is recognised
     *      whatever it put in the envelope fields that do not matter here.
     *      An order id commits to the hash of its `externalCall`, which makes
     *      the deadline read here a property of the order itself.
     */
    function decodeDepositHook(
        bytes calldata externalCall,
        address connector
    ) internal pure returns (bytes32 ref, address receiver, uint64 deadline) {
        if (externalCall.length < 2 || uint8(externalCall[0]) != DLN_ENVELOPE_VERSION) {
            revert InvalidHook();
        }
        ExternalCallEnvelopeV1 memory envelope = abi.decode(
            externalCall[1:],
            (ExternalCallEnvelopeV1)
        );
        ExternalCallPayload memory payload = abi.decode(envelope.payload, (ExternalCallPayload));
        bytes memory callData = payload.callData;
        // selector and three static words
        if (payload.to != connector || callData.length != 100) revert InvalidHook();

        uint256 receiverWord;
        uint256 deadlineWord;
        assembly ("memory-safe") {
            ref := mload(add(callData, 0x24))
            receiverWord := mload(add(callData, 0x44))
            deadlineWord := mload(add(callData, 0x64))
        }
        // The range checks the ABI decoder of `onDeposit` applies: a hook that
        // fails them could never have been executed.
        if (receiverWord > type(uint160).max || deadlineWord > type(uint64).max) {
            revert InvalidHook();
        }
        receiver = address(uint160(receiverWord));
        deadline = uint64(deadlineWord);
        // Selector included: the call must be this one and nothing else.
        if (
            keccak256(callData) !=
            keccak256(abi.encodeCall(ITronDepositHook.onDeposit, (ref, receiver, deadline)))
        ) revert InvalidHook();
    }

    function _validate(uint8 version, uint8 actualKind, uint8 expectedKind) private pure {
        if (version != VERSION || actualKind != expectedKind) revert InvalidMessage();
    }
}
