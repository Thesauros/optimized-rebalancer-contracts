// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {TronGateway} from "../../contracts/connectors/TronGateway.sol";
import {TronTUSDT} from "../../contracts/connectors/TronTUSDT.sol";
import {EvmTronConnector} from "../../contracts/connectors/EvmTronConnector.sol";
import {DeBridgePeer, IPeerMessageReceiver} from "../../contracts/connectors/base/DeBridgePeer.sol";
import {IDeBridgeCallProxy} from "../../contracts/connectors/interfaces/IDeBridgeCallProxy.sol";
import {ConnectorCodec, ITronDepositHook} from "../../contracts/connectors/libraries/ConnectorCodec.sol";
import {ExactTransfer} from "../../contracts/connectors/libraries/ExactTransfer.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TronEntryHarness} from "./TronEntryHarness.sol";
import {MockCallProxy, MockDeBridgeGate, TronUsdtMock} from "./mocks/MockDeBridge.sol";

contract PlainToken is ERC20 {
    uint8 internal immutable _decimals;

    constructor(uint8 decimals_) ERC20("Plain", "PLN") {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Holds no balances; its transfers either fail without a reason or
///      report success without moving anything.
contract SilentToken {
    bool internal lie;

    function setLie(bool lie_) external {
        lie = lie_;
    }

    function balanceOf(address) external pure returns (uint256) {
        return 0;
    }

    function transfer(address, uint256) external view returns (bool) {
        if (!lie) revert();
        return true;
    }

    function transferFrom(address, address, uint256) external view returns (bool) {
        if (!lie) revert();
        return true;
    }
}

/// @dev Just enough of a vault for the connector's constructor to read.
contract VaultStub {
    address public asset;
    uint8 public decimals;

    constructor(address asset_, uint8 decimals_) {
        asset = asset_;
        decimals = decimals_;
    }
}

/// @dev Exposes the library with calldata arguments, as the contracts use it.
contract CodecHarness {
    function messageType(bytes calldata payload) external pure returns (uint8) {
        return ConnectorCodec.messageType(payload);
    }

    function decodeDepositAcks(
        bytes calldata payload
    ) external pure returns (ConnectorCodec.DepositAck[] memory) {
        return ConnectorCodec.decodeDepositAcks(payload);
    }

    function decodeRedeem(bytes calldata payload) external pure returns (ConnectorCodec.Redeem memory) {
        return ConnectorCodec.decodeRedeem(payload);
    }

    function decodePayoutUpdate(
        bytes calldata payload
    ) external pure returns (ConnectorCodec.PayoutUpdate memory) {
        return ConnectorCodec.decodePayoutUpdate(payload);
    }
}

/// @dev Exposes the transfer library.
contract TransferHarness {
    using ExactTransfer for IERC20;

    function pull(IERC20 token, address from, uint256 amount) external {
        token.pullExact(from, amount);
    }

    function push(IERC20 token, address to, uint256 amount) external {
        token.pushExact(to, amount);
    }
}

contract TronEntryAccessTest is TronEntryHarness {
    CodecHarness internal codec;

    function setUp() public override {
        super.setUp();
        codec = new CodecHarness();
    }

    /*//////////////////////////////////////////////////////////////
                               CONSTRUCTION
    //////////////////////////////////////////////////////////////*/

    function testGatewayStartsAsConfigured() public view {
        assertEq(gateway.owner(), owner);
        assertEq(gateway.peer(), address(connector));
        assertEq(gateway.peerChainId(), BASE);
        assertEq(gateway.usdt(), address(usdt));
        assertEq(gateway.peerAsset(), address(usdc));
        assertEq(address(gateway.gate()), address(tronGate));
        assertEq(address(gateway.dlnSource()), address(tronDlnSource));
        assertEq(address(gateway.dlnDestination()), address(tronDlnDestination));
        assertEq(gateway.keeper(), keeper);
        assertEq(gateway.depositHookGas(), 1_000_000);
        assertEq(gateway.minRedeemShares(), ONE);
        assertEq(gateway.messageFee(), TRON_FEE);
        assertEq(gateway.orderFee(), TRON_FEE);

        assertEq(shareToken.gateway(), address(gateway));
        assertEq(shareToken.decimals(), 6);
        assertEq(shareToken.decimals(), vault.decimals(), "mirror and vault share use the same unit");
        assertEq(shareToken.name(), "Thesauros Cross-Chain USDC (TRON)");
        assertEq(shareToken.symbol(), "tUSDT");
        assertEq(shareToken.totalSupply(), 0);
    }

    function testConnectorStartsAsConfigured() public view {
        assertEq(connector.owner(), owner);
        assertEq(connector.peer(), address(gateway));
        assertEq(connector.peerChainId(), TRON);
        assertEq(address(connector.vault()), address(vault));
        assertEq(address(connector.asset()), address(usdc));
        assertEq(connector.peerAsset(), address(usdt));
        assertEq(connector.keeper(), keeper);
        assertEq(connector.keeperWindow(), KEEPER_WINDOW);
        assertEq(connector.stuckDepositDelay(), STUCK_DELAY);
        assertEq(connector.minDepositAssets(), CONNECTOR_MIN_DEPOSIT);
        assertEq(connector.depositCap(), CONNECTOR_CAP);
        assertEq(connector.messageFee(), BASE_FEE);
        assertEq(connector.orderFee(), BASE_FEE);
        assertFalse(connector.paused());
    }

    function testGatewayConstructorRejectsBadArguments() public {
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        new TronGateway(owner, address(usdt), address(usdc), address(0), address(1), address(1), BASE, keeper, "n", "s");
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        new TronGateway(owner, address(usdt), address(usdc), address(1), address(0), address(1), BASE, keeper, "n", "s");
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        new TronGateway(owner, address(usdt), address(usdc), address(1), address(1), address(0), BASE, keeper, "n", "s");
        vm.expectRevert(DeBridgePeer.InvalidChain.selector);
        new TronGateway(owner, address(usdt), address(usdc), address(1), address(1), address(1), 0, keeper, "n", "s");
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new TronGateway(address(0), address(usdt), address(usdc), address(1), address(1), address(1), BASE, keeper, "n", "s");
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        new TronGateway(owner, address(0), address(usdc), address(1), address(1), address(1), BASE, keeper, "n", "s");
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        new TronGateway(owner, address(usdt), address(0), address(1), address(1), address(1), BASE, keeper, "n", "s");
    }

    function _newConnector(
        address vault_,
        address peerAsset_,
        uint64 keeperWindow_,
        uint64 stuckDelay_
    ) internal returns (EvmTronConnector) {
        return
            new EvmTronConnector(
                owner,
                vault_,
                peerAsset_,
                address(baseGate),
                address(baseDlnSource),
                address(baseDlnDestination),
                TRON,
                0,
                keeper,
                keeperWindow_,
                stuckDelay_
            );
    }

    function testConnectorConstructorRejectsBadArguments() public {
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        _newConnector(address(0), address(usdt), KEEPER_WINDOW, STUCK_DELAY);
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        _newConnector(address(vault), address(0), KEEPER_WINDOW, STUCK_DELAY);

        vm.expectRevert(EvmTronConnector.InvalidConfig.selector);
        _newConnector(address(vault), address(usdt), 7 days + 1, STUCK_DELAY);
        vm.expectRevert(EvmTronConnector.InvalidConfig.selector);
        _newConnector(address(vault), address(usdt), KEEPER_WINDOW, 1 days - 1);
        vm.expectRevert(EvmTronConnector.InvalidConfig.selector);
        _newConnector(address(vault), address(usdt), KEEPER_WINDOW, 30 days + 1);

        // the pair is built for a six-decimal asset whose share uses the same unit
        VaultStub noAsset = new VaultStub(address(0), 6);
        vm.expectRevert(EvmTronConnector.InvalidAsset.selector);
        _newConnector(address(noAsset), address(usdt), KEEPER_WINDOW, STUCK_DELAY);
        VaultStub eighteen = new VaultStub(address(new PlainToken(18)), 18);
        vm.expectRevert(EvmTronConnector.InvalidAsset.selector);
        _newConnector(address(eighteen), address(usdt), KEEPER_WINDOW, STUCK_DELAY);
        VaultStub mismatch = new VaultStub(address(usdc), 18);
        vm.expectRevert(EvmTronConnector.InvalidAsset.selector);
        _newConnector(address(mismatch), address(usdt), KEEPER_WINDOW, STUCK_DELAY);

        // both ends of both ranges are accepted, and so is having no keeper window
        _newConnector(address(vault), address(usdt), 0, 1 days);
        _newConnector(address(vault), address(usdt), 7 days, 30 days);
    }

    /*//////////////////////////////////////////////////////////////
                                 PAIRING
    //////////////////////////////////////////////////////////////*/

    function testNothingWorksBeforeThePairIsBound() public {
        TronGateway lone = new TronGateway(
            owner,
            address(usdt),
            address(usdc),
            address(tronGate),
            address(tronDlnSource),
            address(tronDlnDestination),
            BASE,
            keeper,
            "n",
            "s"
        );
        EvmTronConnector loneConnector = _newConnector(address(vault), address(usdt), KEEPER_WINDOW, STUCK_DELAY);
        vm.prank(owner);
        loneConnector.setDepositLimits(1, type(uint256).max);

        vm.expectRevert(DeBridgePeer.PeerNotSet.selector);
        lone.depositOrder(ONE, ONE, uint64(block.timestamp) + 1 hours, dave, dave, bytes32(0));
        vm.expectRevert(DeBridgePeer.PeerNotSet.selector);
        lone.receiveMessage(hex"00");
        vm.expectRevert(DeBridgePeer.PeerNotSet.selector);
        loneConnector.receiveMessage(hex"00");

        usdc.mint(stranger, 10 * ONE);
        vm.startPrank(stranger);
        usdc.approve(address(loneConnector), 10 * ONE);
        vm.expectRevert(DeBridgePeer.PeerNotSet.selector);
        loneConnector.onDeposit(bytes32(0), dave, uint64(block.timestamp) + 1);
        vm.stopPrank();
    }

    function testThePairIsBoundOnceAndForAll() public {
        vm.startPrank(owner);
        vm.expectRevert(DeBridgePeer.PeerAlreadySet.selector);
        gateway.setPeer(attacker);
        vm.expectRevert(DeBridgePeer.PeerAlreadySet.selector);
        connector.setPeer(attacker);
        vm.stopPrank();

        EvmTronConnector fresh = _newConnector(address(vault), address(usdt), KEEPER_WINDOW, STUCK_DELAY);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        fresh.setPeer(attacker);
        vm.prank(owner);
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        fresh.setPeer(address(0));
    }

    /*//////////////////////////////////////////////////////////////
                         MESSAGE AUTHENTICATION
    //////////////////////////////////////////////////////////////*/

    function _acks(address receiver, uint256 amount) internal pure returns (bytes memory) {
        ConnectorCodec.DepositAck[] memory acks = new ConnectorCodec.DepositAck[](1);
        acks[0] = ConnectorCodec.DepositAck({ref: bytes32("forged"), receiver: receiver, shares: amount});
        return ConnectorCodec.encodeDepositAcks(acks);
    }

    function _redeem(address who, uint256 amount) internal pure returns (bytes memory) {
        return
            ConnectorCodec.encodeRedeem(
                ConnectorCodec.Redeem({redeemId: 777, owner: who, receiver: who, shares: amount, minAssetsOut: 1})
            );
    }

    function _mockProxyOrigin(MockDeBridgeGate gate_, uint256 chainId, bytes memory sender) internal {
        address proxy = address(gate_.callProxy());
        vm.mockCall(
            proxy,
            abi.encodeWithSelector(IDeBridgeCallProxy.submissionChainIdFrom.selector),
            abi.encode(chainId)
        );
        vm.mockCall(
            proxy,
            abi.encodeWithSelector(IDeBridgeCallProxy.submissionNativeSender.selector),
            abi.encode(sender)
        );
    }

    function testGatewayMintsOnlyOnAMessageFromTheConnector() public {
        bytes memory payload = _acks(attacker, 1_000_000 * ONE);

        vm.prank(attacker);
        vm.expectRevert(DeBridgePeer.NotCallProxy.selector);
        gateway.receiveMessage(payload);

        // The gate itself is not the call proxy.
        vm.prank(address(tronGate));
        vm.expectRevert(DeBridgePeer.NotCallProxy.selector);
        gateway.receiveMessage(payload);

        address proxy = address(tronGate.callProxy());
        // the proxy calling outside a message: no origin at all
        vm.prank(proxy);
        vm.expectRevert(abi.encodeWithSelector(DeBridgePeer.WrongSourceChain.selector, 0));
        gateway.receiveMessage(payload);

        // the right sender address on another chain
        _mockProxyOrigin(tronGate, 1, abi.encodePacked(address(connector)));
        vm.prank(proxy);
        vm.expectRevert(abi.encodeWithSelector(DeBridgePeer.WrongSourceChain.selector, 1));
        gateway.receiveMessage(payload);

        // the right chain, another sender
        _mockProxyOrigin(tronGate, BASE, abi.encodePacked(attacker));
        vm.prank(proxy);
        vm.expectRevert(DeBridgePeer.WrongPeer.selector);
        gateway.receiveMessage(payload);

        // a sender whose bytes only start with the connector's address
        _mockProxyOrigin(tronGate, BASE, abi.encodePacked(address(connector), uint8(0)));
        vm.prank(proxy);
        vm.expectRevert(DeBridgePeer.WrongPeer.selector);
        gateway.receiveMessage(payload);

        assertEq(shareToken.totalSupply(), 0);

        // and the genuine origin
        _mockProxyOrigin(tronGate, BASE, abi.encodePacked(address(connector)));
        vm.prank(proxy);
        gateway.receiveMessage(payload);
        assertEq(shareToken.balanceOf(attacker), 1_000_000 * ONE);
    }

    function testGatewayRejectsForgedOriginsDeliveredThroughTheGate() public {
        bytes memory data = abi.encodeCall(IPeerMessageReceiver.receiveMessage, (_acks(attacker, ONE)));
        vm.expectRevert(MockCallProxy.ExternalCallFailed.selector);
        tronGate.deliver(BASE, abi.encodePacked(attacker), address(gateway), data);
        vm.expectRevert(MockCallProxy.ExternalCallFailed.selector);
        tronGate.deliver(1, abi.encodePacked(address(connector)), address(gateway), data);
        // a message sent without the flag that exposes its sender
        vm.expectRevert(MockCallProxy.ExternalCallFailed.selector);
        tronGate.deliverWithoutSender(address(gateway), data);
        assertEq(shareToken.totalSupply(), 0);
    }

    function testConnectorActsOnlyOnAMessageFromTheGateway() public {
        (, uint256 shares) = _depositAndMint(dave, 1_000 * ONE, 998 * ONE);
        bytes memory payload = _redeem(attacker, shares);

        vm.prank(attacker);
        vm.expectRevert(DeBridgePeer.NotCallProxy.selector);
        connector.receiveMessage(payload);

        address proxy = address(baseGate.callProxy());
        _mockProxyOrigin(baseGate, 1, abi.encodePacked(address(gateway)));
        vm.prank(proxy);
        vm.expectRevert(abi.encodeWithSelector(DeBridgePeer.WrongSourceChain.selector, 1));
        connector.receiveMessage(payload);

        _mockProxyOrigin(baseGate, TRON, abi.encodePacked(attacker));
        vm.prank(proxy);
        vm.expectRevert(DeBridgePeer.WrongPeer.selector);
        connector.receiveMessage(payload);

        assertEq(connector.allocatedShares(), shares);
        assertEq(uint8(connector.getPayout(777).state), uint8(EvmTronConnector.PayoutState.None));
    }

    /// @dev The call proxy is read from the gate on every message, so a gate
    ///      that replaces it does not leave the pair listening to the old one.
    function testReplacedCallProxyIsFollowed() public {
        usdc.mint(stranger, 100 * ONE);
        vm.startPrank(stranger);
        usdc.approve(address(connector), 100 * ONE);
        uint256 depositId = connector.onDeposit(bytes32("x"), dave, uint64(block.timestamp) + 1);
        vm.stopPrank();
        _cycle();
        uint256 messageIndex = _finalize(depositId);

        address oldProxy = address(tronGate.callProxy());
        tronGate.replaceCallProxy();
        assertTrue(address(tronGate.callProxy()) != oldProxy);

        // The retired proxy still says the right things about the message,
        // and the gateway no longer listens to it.
        MockDeBridgeGate.Message memory message = baseGate.getMessage(messageIndex);
        vm.mockCall(
            oldProxy,
            abi.encodeWithSelector(IDeBridgeCallProxy.submissionChainIdFrom.selector),
            abi.encode(BASE)
        );
        vm.mockCall(
            oldProxy,
            abi.encodeWithSelector(IDeBridgeCallProxy.submissionNativeSender.selector),
            abi.encode(abi.encodePacked(message.sender))
        );
        vm.prank(oldProxy);
        (bool ok, bytes memory reason) = address(gateway).call(message.data);
        assertFalse(ok);
        assertEq(bytes4(reason), DeBridgePeer.NotCallProxy.selector);

        _relayToTron(messageIndex);
        assertGt(shareToken.balanceOf(dave), 0);
    }

    function testEachSideRejectsTheOtherSidesMessages() public {
        // a redemption delivered to the gateway
        bytes memory toGateway = abi.encodeCall(IPeerMessageReceiver.receiveMessage, (_redeem(dave, ONE)));
        vm.expectRevert(MockCallProxy.ExternalCallFailed.selector);
        tronGate.deliver(BASE, abi.encodePacked(address(connector)), address(gateway), toGateway);

        // an acknowledgement delivered to the connector
        bytes memory toConnector = abi.encodeCall(IPeerMessageReceiver.receiveMessage, (_acks(dave, ONE)));
        vm.expectRevert(MockCallProxy.ExternalCallFailed.selector);
        baseGate.deliver(TRON, abi.encodePacked(address(gateway)), address(connector), toConnector);

        _mockProxyOrigin(baseGate, TRON, abi.encodePacked(address(gateway)));
        vm.startPrank(address(baseGate.callProxy()));
        vm.expectRevert(EvmTronConnector.InvalidMessage.selector);
        connector.receiveMessage(_acks(dave, ONE));
        // a message of another protocol version
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        connector.receiveMessage(abi.encode(uint8(2), uint8(2), uint256(0)));
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        connector.receiveMessage(hex"");
        vm.stopPrank();
    }

    function testConnectorRejectsMalformedRedemptions() public {
        (, uint256 shares) = _depositAndMint(dave, 1_000 * ONE, 998 * ONE);
        _mockProxyOrigin(baseGate, TRON, abi.encodePacked(address(gateway)));
        vm.startPrank(address(baseGate.callProxy()));

        ConnectorCodec.Redeem memory message = ConnectorCodec.Redeem({
            redeemId: 1,
            owner: dave,
            receiver: dave,
            shares: shares,
            minAssetsOut: 1
        });
        message.redeemId = 0;
        vm.expectRevert(EvmTronConnector.InvalidMessage.selector);
        connector.receiveMessage(ConnectorCodec.encodeRedeem(message));
        // an id in the range reserved for refunded deposits
        message.redeemId = connector.REFUND_PAYOUT_FLAG() | 1;
        vm.expectRevert(EvmTronConnector.InvalidMessage.selector);
        connector.receiveMessage(ConnectorCodec.encodeRedeem(message));
        message.redeemId = 1;
        message.shares = 0;
        vm.expectRevert(EvmTronConnector.InvalidMessage.selector);
        connector.receiveMessage(ConnectorCodec.encodeRedeem(message));
        message.shares = shares;
        message.owner = address(0);
        vm.expectRevert(EvmTronConnector.InvalidMessage.selector);
        connector.receiveMessage(ConnectorCodec.encodeRedeem(message));
        message.owner = dave;
        message.receiver = address(0);
        vm.expectRevert(EvmTronConnector.InvalidMessage.selector);
        connector.receiveMessage(ConnectorCodec.encodeRedeem(message));
        message.receiver = dave;
        message.minAssetsOut = 0;
        vm.expectRevert(EvmTronConnector.InvalidMessage.selector);
        connector.receiveMessage(ConnectorCodec.encodeRedeem(message));

        // more shares than the mirror could ever have burned
        message.minAssetsOut = 1;
        message.shares = shares + 1;
        vm.expectRevert();
        connector.receiveMessage(ConnectorCodec.encodeRedeem(message));

        // the genuine one, and then its replay
        message.shares = shares;
        connector.receiveMessage(ConnectorCodec.encodeRedeem(message));
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.receiveMessage(ConnectorCodec.encodeRedeem(message));
        vm.stopPrank();
        assertEq(connector.allocatedShares(), 0);
    }

    /*//////////////////////////////////////////////////////////////
                                OWNER POWERS
    //////////////////////////////////////////////////////////////*/

    function testOnlyTheOwnerAdministersTheGateway() public {
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker);
        vm.startPrank(attacker);
        vm.expectRevert(unauthorized);
        gateway.setKeeper(attacker);
        vm.expectRevert(unauthorized);
        gateway.setMinRedeemShares(2);
        vm.expectRevert(unauthorized);
        gateway.setDepositHookGas(400_000);
        vm.expectRevert(unauthorized);
        gateway.rescueToken(address(usdt), attacker, 1);
        vm.expectRevert(unauthorized);
        gateway.setPeer(attacker);
        vm.stopPrank();
    }

    function testOnlyTheOwnerAdministersTheConnector() public {
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker);
        vm.startPrank(attacker);
        vm.expectRevert(unauthorized);
        connector.setKeeper(attacker);
        vm.expectRevert(unauthorized);
        connector.setDepositLimits(1, 1);
        vm.expectRevert(unauthorized);
        connector.pause();
        vm.expectRevert(unauthorized);
        connector.unpause();
        vm.expectRevert(unauthorized);
        connector.rescueToken(address(usdt), attacker, 1);
        vm.stopPrank();
    }

    function testGatewaySettingsAreBounded() public {
        vm.startPrank(owner);
        vm.expectRevert(TronGateway.InvalidLimits.selector);
        gateway.setMinRedeemShares(0);
        // The minimum cannot be turned into a lock on leaving.
        vm.expectRevert(TronGateway.InvalidLimits.selector);
        gateway.setMinRedeemShares(10 * ONE + 1);
        gateway.setMinRedeemShares(10 * ONE);
        assertEq(gateway.minRedeemShares(), 10 * ONE);

        vm.expectRevert(TronGateway.InvalidHookGas.selector);
        gateway.setDepositHookGas(299_999);
        vm.expectRevert(TronGateway.InvalidHookGas.selector);
        gateway.setDepositHookGas(5_000_001);
        gateway.setDepositHookGas(300_000);
        gateway.setDepositHookGas(5_000_000);

        gateway.setKeeper(erin);
        assertEq(gateway.keeper(), erin);
        vm.stopPrank();
    }

    function testConnectorSettings() public {
        vm.startPrank(owner);
        vm.expectRevert(EvmTronConnector.InvalidConfig.selector);
        connector.setDepositLimits(0, 1);
        connector.setDepositLimits(7 * ONE, 0);
        assertEq(connector.minDepositAssets(), 7 * ONE);
        assertEq(connector.depositCap(), 0, "a zero cap closes deposits");
        connector.setKeeper(erin);
        assertEq(connector.keeper(), erin);
        vm.expectRevert(Pausable.ExpectedPause.selector);
        connector.unpause();
        connector.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        connector.pause();
        vm.stopPrank();
    }

    function testOwnershipMovesInTwoSteps() public {
        vm.prank(owner);
        connector.transferOwnership(erin);
        assertEq(connector.owner(), owner, "nothing changes until the new owner accepts");
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        connector.acceptOwnership();
        vm.prank(erin);
        connector.acceptOwnership();
        assertEq(connector.owner(), erin);

        vm.prank(owner);
        gateway.transferOwnership(erin);
        vm.prank(erin);
        gateway.acceptOwnership();
        assertEq(gateway.owner(), erin);
    }

    /// @dev What the owner can take out of the connector is what never
    ///      belonged to a user: not the asset, not the vault share.
    function testConnectorRescueCannotTouchUserMoney() public {
        (, uint256 shares) = _depositAndMint(dave, 1_000 * ONE, 998 * ONE);
        _redeemToReady(dave, shares / 2, 1, dave);
        assertGt(usdc.balanceOf(address(connector)), 0);
        assertGt(vault.balanceOf(address(connector)), 0);

        PlainToken stray = new PlainToken(18);
        stray.mint(address(connector), 5 ether);

        vm.startPrank(owner);
        vm.expectRevert(EvmTronConnector.BackingTokenRescueForbidden.selector);
        connector.rescueToken(address(usdc), owner, 1);
        vm.expectRevert(EvmTronConnector.BackingTokenRescueForbidden.selector);
        connector.rescueToken(address(vault), owner, 1);
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        connector.rescueToken(address(stray), address(0), 1);
        connector.rescueToken(address(stray), erin, 5 ether);
        vm.stopPrank();
        assertEq(stray.balanceOf(erin), 5 ether);
    }

    /// @dev The gateway holds nothing of its users, so anything found in it,
    ///      USDT included, was sent there by mistake.
    function testGatewayRescueReturnsStrayTokens() public {
        usdt.mint(address(gateway), 12 * ONE);
        vm.startPrank(owner);
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        gateway.rescueToken(address(usdt), address(0), 1);
        // TRON USDT answers `false` on a transfer that worked
        gateway.rescueToken(address(usdt), erin, 12 * ONE);
        vm.stopPrank();
        assertEq(usdt.balanceOf(erin), 12 * ONE);
    }

    function testOnlyTheGatewayChangesTheMirrorSupply() public {
        _depositAndMint(dave, 1_000 * ONE, 998 * ONE);
        vm.startPrank(attacker);
        vm.expectRevert(TronTUSDT.Unauthorized.selector);
        shareToken.mint(attacker, 1);
        vm.expectRevert(TronTUSDT.Unauthorized.selector);
        shareToken.burnFrom(dave, 1);
        vm.stopPrank();
        vm.prank(owner);
        vm.expectRevert(TronTUSDT.Unauthorized.selector);
        shareToken.mint(owner, 1);
    }

    function testMessageFeeFollowsTheChainSpecificFee() public {
        assertEq(gateway.messageFee(), TRON_FEE);
        tronGate.setChainFixedFee(BASE, 9_000_000);
        assertEq(gateway.messageFee(), 9_000_000);
        tronGate.setChainFixedFee(BASE, 0);
        tronGate.setFixedFee(5_000_000);
        assertEq(gateway.messageFee(), 5_000_000);
    }

    /*//////////////////////////////////////////////////////////////
                                   CODEC
    //////////////////////////////////////////////////////////////*/

    /// @dev The hook envelope the deBridge API itself produced on 2026-12-04
    ///      (GET dln.debridge.finance/v1.0/dln/order/create-tx, TRON USDT to
    ///      Base USDC, dlnHook = evm_transaction_call to USDC `balanceOf`,
    ///      gas 1000000). Building the same fields with the codec's structs
    ///      must give the same bytes, or live takers would not read our hooks
    ///      the way we write them.
    function testEnvelopeLayoutMatchesTheDeBridgeApi() public pure {
        bytes
            memory golden = hex"0100000000000000000000000000000000000000000000000000000000000000200000000000000000000000006dd1b3455bdc69b5c948a5ce6c38bc51b8ab6456000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda0291300000000000000000000000000000000000000000000000000000000000f42400000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000002470a082310000000000000000000000006dd1b3455bdc69b5c948a5ce6c38bc51b8ab645600000000000000000000000000000000000000000000000000000000";
        address account = 0x6Dd1B3455Bdc69B5c948a5CE6c38bC51B8AB6456;
        bytes memory built = abi.encodePacked(
            uint8(1),
            abi.encode(
                ConnectorCodec.ExternalCallEnvelopeV1({
                    fallbackAddress: account,
                    executorAddress: address(0),
                    executionFee: 0,
                    allowDelayedExecution: false,
                    requireSuccessfulExecution: true,
                    payload: abi.encode(
                        ConnectorCodec.ExternalCallPayload({
                            to: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913,
                            txGas: 1_000_000,
                            callData: abi.encodeWithSelector(IERC20.balanceOf.selector, account)
                        })
                    )
                })
            )
        );
        assertEq(built, golden);
    }

    function testDepositHookIsTheEnvelopeItClaimsToBe() public view {
        bytes memory hook = connector.depositHook(1_000_000, bytes32("ref"), dave, 1_900_000_000);
        bytes memory expected = abi.encodePacked(
            uint8(1),
            abi.encode(
                ConnectorCodec.ExternalCallEnvelopeV1({
                    fallbackAddress: dave,
                    executorAddress: address(0),
                    executionFee: 0,
                    allowDelayedExecution: false,
                    requireSuccessfulExecution: true,
                    payload: abi.encode(
                        ConnectorCodec.ExternalCallPayload({
                            to: address(connector),
                            txGas: 1_000_000,
                            callData: abi.encodeCall(
                                ITronDepositHook.onDeposit,
                                (bytes32("ref"), dave, 1_900_000_000)
                            )
                        })
                    )
                })
            )
        );
        assertEq(hook, expected);
    }

    function testFuzzAcksRoundTrip(bytes32 ref, address receiver, uint256 amount, uint8 count) public view {
        uint256 length = bound(count, 1, 16);
        ConnectorCodec.DepositAck[] memory acks = new ConnectorCodec.DepositAck[](length);
        for (uint256 i; i < length; ++i) {
            acks[i] = ConnectorCodec.DepositAck({
                ref: keccak256(abi.encode(ref, i)),
                receiver: receiver,
                shares: amount
            });
        }
        bytes memory payload = ConnectorCodec.encodeDepositAcks(acks);
        assertEq(codec.messageType(payload), 1);
        ConnectorCodec.DepositAck[] memory decoded = codec.decodeDepositAcks(payload);
        assertEq(decoded.length, length);
        for (uint256 i; i < length; ++i) {
            assertEq(decoded[i].ref, acks[i].ref);
            assertEq(decoded[i].receiver, receiver);
            assertEq(decoded[i].shares, amount);
        }
    }

    function testFuzzRedeemRoundTrip(ConnectorCodec.Redeem memory message) public view {
        bytes memory payload = ConnectorCodec.encodeRedeem(message);
        assertEq(codec.messageType(payload), 2);
        ConnectorCodec.Redeem memory decoded = codec.decodeRedeem(payload);
        assertEq(abi.encode(decoded), abi.encode(message));
    }

    function testFuzzPayoutUpdateRoundTrip(ConnectorCodec.PayoutUpdate memory message) public view {
        bytes memory payload = ConnectorCodec.encodePayoutUpdate(message);
        assertEq(codec.messageType(payload), 3);
        ConnectorCodec.PayoutUpdate memory decoded = codec.decodePayoutUpdate(payload);
        assertEq(abi.encode(decoded), abi.encode(message));
    }

    function testCodecRejectsWhatItDidNotWrite() public {
        ConnectorCodec.DepositAck[] memory none = new ConnectorCodec.DepositAck[](0);
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        codec.decodeDepositAcks(abi.encode(uint8(3), uint8(1), none));

        ConnectorCodec.DepositAck[] memory tooMany = new ConnectorCodec.DepositAck[](17);
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        codec.decodeDepositAcks(abi.encode(uint8(3), uint8(1), tooMany));

        ConnectorCodec.DepositAck[] memory one = new ConnectorCodec.DepositAck[](1);
        // another version, and another type under the right version
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        codec.decodeDepositAcks(abi.encode(uint8(2), uint8(1), one));
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        codec.decodeDepositAcks(abi.encode(uint8(3), uint8(2), one));

        ConnectorCodec.Redeem memory redeem;
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        codec.decodeRedeem(abi.encode(uint8(3), uint8(3), redeem));
        ConnectorCodec.PayoutUpdate memory update;
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        codec.decodePayoutUpdate(abi.encode(uint8(3), uint8(2), update));

        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        codec.messageType(hex"");
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        codec.messageType(abi.encodePacked(uint256(3)));
        vm.expectRevert(ConnectorCodec.InvalidMessage.selector);
        codec.messageType(abi.encode(uint8(4), uint8(1)));
        // a truncated body
        vm.expectRevert();
        codec.decodeRedeem(abi.encode(uint8(3), uint8(2)));
    }

    /*//////////////////////////////////////////////////////////////
                            EXACT TRANSFERS
    //////////////////////////////////////////////////////////////*/

    function testExactTransferHandlesTronUsdt() public {
        TransferHarness harness = new TransferHarness();
        TronUsdtMock token = new TronUsdtMock();
        token.mint(dave, 100 * ONE);
        vm.prank(dave);
        token.approve(address(harness), 100 * ONE);

        harness.pull(IERC20(address(token)), dave, 60 * ONE);
        // `transfer` returns false here, and the push still counts as done
        harness.push(IERC20(address(token)), erin, 60 * ONE);
        assertEq(token.balanceOf(erin), 60 * ONE);

        // a failed transfer still reverts, with the token's own reason
        vm.expectRevert();
        harness.push(IERC20(address(token)), erin, 1);
        vm.expectRevert();
        harness.pull(IERC20(address(token)), dave, 41 * ONE);

        // a fee taken on the way in is not silently absorbed
        token.setFeeBps(100);
        vm.expectRevert(
            abi.encodeWithSelector(
                ExactTransfer.UnexpectedTokenAmount.selector,
                address(token),
                40 * ONE,
                40 * ONE - (40 * ONE) / 100
            )
        );
        harness.pull(IERC20(address(token)), dave, 40 * ONE);

        // an address without code is not a token: reading its balance fails
        vm.expectRevert(bytes(""));
        harness.push(IERC20(address(0xdead)), erin, 1);
        vm.expectRevert(bytes(""));
        harness.pull(IERC20(address(0xdead)), dave, 1);
    }

    /// @dev A token that fails without a reason is reported by address.
    function testExactTransferNamesATokenThatFailsSilently() public {
        TransferHarness harness = new TransferHarness();
        SilentToken token = new SilentToken();
        vm.expectRevert(abi.encodeWithSelector(ExactTransfer.TokenCallFailed.selector, address(token)));
        harness.push(IERC20(address(token)), erin, 1);
        vm.expectRevert(abi.encodeWithSelector(ExactTransfer.TokenCallFailed.selector, address(token)));
        harness.pull(IERC20(address(token)), dave, 1);

        // one that says it worked and moved nothing is caught by the balance
        token.setLie(true);
        vm.expectRevert(
            abi.encodeWithSelector(ExactTransfer.UnexpectedTokenAmount.selector, address(token), 1, 0)
        );
        harness.push(IERC20(address(token)), erin, 1);
        vm.expectRevert(
            abi.encodeWithSelector(ExactTransfer.UnexpectedTokenAmount.selector, address(token), 1, 0)
        );
        harness.pull(IERC20(address(token)), dave, 1);
    }
}
