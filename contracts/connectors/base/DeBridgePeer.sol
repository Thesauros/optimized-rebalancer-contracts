// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IDeBridgeGate} from "../interfaces/IDeBridgeGate.sol";
import {IDeBridgeCallProxy} from "../interfaces/IDeBridgeCallProxy.sol";
import {IDlnSource} from "../interfaces/IDlnSource.sol";
import {IDlnDestination} from "../interfaces/IDlnDestination.sol";

/// @notice Entry point for an authenticated message from the paired contract.
interface IPeerMessageReceiver {
    function receiveMessage(bytes calldata payload) external;
}

/**
 * @title DeBridgePeer
 * @notice One side of a pair of contracts on two chains that talk to each
 *         other through deBridge: authenticated messages through the gate
 *         (DMP) and value transfers through DLN orders.
 * @dev The two transports give very different guarantees and the contracts
 *      built on this base rely on the difference:
 *
 *      - A message is executed by the gate's call proxy only after the
 *        deBridge validators signed it, and the proxy exposes the chain and
 *        the address it was sent from. `onlyPeerMessage` accepts a call only
 *        when both match the paired contract. This is the only authenticated
 *        channel.
 *      - A DLN order is fulfilled by whoever chooses to, with whatever order
 *        data they supply; fulfilment does not prove that the order exists on
 *        the source chain. Anything that arrives with a fulfilment is
 *        therefore real value with unauthenticated instructions attached.
 *
 *      The pair is bound once: `peer` starts empty, nothing works until it is
 *      set, and it can never be changed afterwards.
 */
abstract contract DeBridgePeer {
    /// @dev `OrderGiveStatus.ClaimedCancel` in DlnSource: the order was
    ///      cancelled and its give amount and fees were refunded.
    uint8 private constant GIVE_STATUS_CLAIMED_CANCEL = 3;

    error AddressZero();
    error InvalidChain();
    error PeerNotSet();
    error PeerAlreadySet();
    error NotCallProxy();
    error WrongSourceChain(uint256 chainId);
    error WrongPeer();

    IDeBridgeGate public immutable gate;
    IDlnSource public immutable dlnSource;
    IDlnDestination public immutable dlnDestination;

    /// @notice deBridge id of the chain the paired contract lives on.
    uint256 public immutable peerChainId;

    /// @notice The paired contract. TRON addresses are used in their 20-byte
    ///         form, which is what deBridge uses for them.
    address public peer;

    event PeerSet(address indexed peer);

    modifier onlyPeerMessage() {
        _checkPeerMessage();
        _;
    }

    constructor(address gate_, address dlnSource_, address dlnDestination_, uint256 peerChainId_) {
        if (gate_ == address(0) || dlnSource_ == address(0) || dlnDestination_ == address(0)) {
            revert AddressZero();
        }
        if (peerChainId_ == 0) revert InvalidChain();
        gate = IDeBridgeGate(gate_);
        dlnSource = IDlnSource(dlnSource_);
        dlnDestination = IDlnDestination(dlnDestination_);
        peerChainId = peerChainId_;
    }

    /// @notice Native fee the gate keeps for one message to the peer chain.
    ///         Anything sent on top of it is paid to whoever claims the
    ///         message there.
    function messageFee() public view returns (uint256 fee) {
        (fee, , ) = gate.getChainToConfig(peerChainId);
        if (fee == 0) fee = gate.globalFixedNativeFee();
    }

    /// @notice Native fee DLN requires, exactly, for creating one order.
    function orderFee() public view returns (uint256) {
        return dlnSource.globalFixedNativeFee();
    }

    function _setPeer(address peer_) internal {
        if (peer_ == address(0)) revert AddressZero();
        if (peer != address(0)) revert PeerAlreadySet();
        peer = peer_;
        emit PeerSet(peer_);
    }

    function _requirePeer() internal view returns (address peer_) {
        peer_ = peer;
        if (peer_ == address(0)) revert PeerNotSet();
    }

    function _sendToPeer(bytes memory payload, uint256 value) internal returns (bytes32 submissionId) {
        address peer_ = _requirePeer();
        submissionId = gate.sendMessage{value: value}(
            peerChainId,
            abi.encodePacked(peer_),
            abi.encodeCall(IPeerMessageReceiver.receiveMessage, (payload))
        );
    }

    /// @dev True once DlnSource refunded the order to its cancel beneficiary.
    ///      The refund itself is a plain transfer with no callback, so this
    ///      status is the only on-chain proof that the money came back.
    function _isOrderCancelled(bytes32 orderId) internal view returns (bool) {
        (uint8 status, , , , , , , ) = dlnSource.giveOrders(orderId);
        return status == GIVE_STATUS_CLAIMED_CANCEL;
    }

    function _checkPeerMessage() private view {
        address peer_ = _requirePeer();
        IDeBridgeCallProxy proxy = IDeBridgeCallProxy(gate.callProxy());
        if (msg.sender != address(proxy)) revert NotCallProxy();
        uint256 sourceChain = proxy.submissionChainIdFrom();
        if (sourceChain != peerChainId) revert WrongSourceChain(sourceChain);
        if (keccak256(proxy.submissionNativeSender()) != keccak256(abi.encodePacked(peer_))) {
            revert WrongPeer();
        }
    }
}
