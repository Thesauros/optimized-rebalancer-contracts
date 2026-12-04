// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IEpochVault} from "../../contracts/tick/interfaces/IEpochVault.sol";
import {TronGateway} from "../../contracts/connectors/TronGateway.sol";
import {EvmTronConnector} from "../../contracts/connectors/EvmTronConnector.sol";
import {DeBridgePeer} from "../../contracts/connectors/base/DeBridgePeer.sol";
import {IDlnDestination} from "../../contracts/connectors/interfaces/IDlnDestination.sol";
import {IDlnSource} from "../../contracts/connectors/interfaces/IDlnSource.sol";
import {TronEntryHarness} from "./TronEntryHarness.sol";
import {DlnOrderCodec, MockCallProxy, MockDeBridgeGate, MockDlnDestination} from "./mocks/MockDeBridge.sol";

contract TronEntryRedeemTest is TronEntryHarness {
    uint256 internal shares;

    function setUp() public override {
        super.setUp();
        (, shares) = _depositAndMint(dave, 1_000 * ONE, 998 * ONE);
    }

    function _payoutState(uint256 payoutId) internal view returns (EvmTronConnector.PayoutState) {
        return connector.getPayout(payoutId).state;
    }

    function _assertState(uint256 payoutId, EvmTronConnector.PayoutState expected) internal view {
        assertEq(uint8(_payoutState(payoutId)), uint8(expected), "payout state");
    }

    /*//////////////////////////////////////////////////////////////
                               HAPPY PATH
    //////////////////////////////////////////////////////////////*/

    function testRedeemPaysUsdtOnTron() public {
        uint256 minOut = 900 * ONE;
        (uint256 redeemId, uint256 messageIndex) = _tronRedeem(dave, shares, minOut, erin);

        // TRON: the mirror is burned at once. Base has not heard yet and still
        // counts the shares as backing, which is the safe side to err on.
        assertEq(redeemId, 1);
        assertEq(shareToken.balanceOf(dave), 0);
        assertEq(shareToken.totalSupply(), 0);
        assertEq(connector.allocatedShares(), shares);
        assertEq(gateway.redeemCount(), 1);
        _assertBacked();

        // Base: the message queues the shares in the vault.
        _relayToBase(messageIndex);
        EvmTronConnector.Payout memory payout = connector.getPayout(redeemId);
        assertEq(uint8(payout.state), uint8(EvmTronConnector.PayoutState.Requested));
        assertEq(payout.controller, dave);
        assertEq(payout.receiver, erin);
        assertEq(payout.shares, shares);
        assertEq(payout.minAssetsOut, minOut);
        assertFalse(payout.toBase);
        assertEq(connector.allocatedShares(), 0);
        assertEq(connector.queuedRedeemShares(), 0);
        assertEq(vault.balanceOf(address(connector)), 0, "shares moved into the vault's escrow");
        IEpochVault.Request memory request = vault.getRequest(payout.vaultRequestId);
        assertEq(request.owner, address(connector));
        assertEq(request.receiver, address(connector));
        assertEq(request.amount, shares);
        _assertBacked();

        // Not claimable before the epoch clears and is funded.
        vm.expectRevert(IEpochVault.RequestNotClaimable.selector);
        connector.claimPayout(redeemId);

        _cycle();
        vm.prank(stranger);
        connector.claimPayout(redeemId);
        payout = connector.getPayout(redeemId);
        uint256 assets = (shares * vault.getEpoch(request.epoch).priceRedeem) / WAD;
        assertEq(uint8(payout.state), uint8(EvmTronConnector.PayoutState.Ready));
        assertEq(payout.assets, assets);
        assertEq(payout.readyAt, block.timestamp);
        assertEq(usdc.balanceOf(address(connector)), assets);
        assertEq(connector.pendingPayoutAssets(), assets);
        assertGt(assets, 990 * ONE);
        _assertBacked();

        // The keeper bridges it at a quote above the user's floor.
        uint256 quote = 985 * ONE;
        IDlnDestination.Order memory order = _settle(keeper, redeemId, quote);
        bytes32 orderId = DlnOrderCodec.orderId(order);
        assertEq(order.giveChainId, BASE);
        assertEq(order.takeChainId, TRON);
        assertEq(order.giveTokenAddress, abi.encodePacked(address(usdc)));
        assertEq(order.giveAmount, assets - (assets * 4) / 10_000);
        assertEq(order.takeTokenAddress, abi.encodePacked(address(usdt)));
        assertEq(order.takeAmount, quote);
        assertEq(order.receiverDst, abi.encodePacked(erin));
        assertEq(order.orderAuthorityAddressDst, abi.encodePacked(address(gateway)));
        assertEq(order.allowedCancelBeneficiarySrc, abi.encodePacked(address(connector)));
        assertEq(order.givePatchAuthoritySrc, abi.encodePacked(address(connector)));
        assertEq(order.allowedTakerDst.length, 0);
        assertEq(order.externalCall.length, 0, "a payout carries no hook");

        payout = connector.getPayout(redeemId);
        assertEq(uint8(payout.state), uint8(EvmTronConnector.PayoutState.Bridging));
        assertEq(payout.orderId, orderId);
        assertEq(payout.feePayer, keeper);
        assertEq(payout.orderFee, BASE_FEE);
        assertEq(usdc.balanceOf(address(connector)), 0);
        assertEq(usdc.allowance(address(connector), address(baseDlnSource)), 0);
        assertEq(connector.pendingPayoutAssets(), 0);
        assertEq(address(connector).balance, 0);

        // TRON: a taker pays the receiver directly; the gateway is not involved.
        _fillPayout(order, quote);
        assertEq(usdt.balanceOf(erin), quote);
        assertEq(usdt.balanceOf(address(gateway)), 0);

        // The taker unlocks the give side. The payout is over.
        assertTrue(baseDlnSource.mockClaimUnlock(orderId, taker));
        vm.expectRevert(EvmTronConnector.OrderNotCancelled.selector);
        connector.reopenPayout(redeemId);
        vm.prank(keeper);
        vm.expectRevert(EvmTronConnector.NothingOwed.selector);
        connector.withdrawNative(payable(keeper));
        _assertBacked();
    }

    function testSettleCollectsFromTheVaultWhenNobodyClaimedYet() public {
        (uint256 redeemId, uint256 messageIndex) = _tronRedeem(dave, shares, 900 * ONE, dave);
        _relayToBase(messageIndex);
        _cycle();
        _assertState(redeemId, EvmTronConnector.PayoutState.Requested);
        IDlnDestination.Order memory order = _settle(keeper, redeemId, 950 * ONE);
        _assertState(redeemId, EvmTronConnector.PayoutState.Bridging);
        _fillPayout(order, 950 * ONE);
        assertEq(usdt.balanceOf(dave), 950 * ONE);
    }

    function testPartialRedeemLeavesTheRestBacked() public {
        uint256 part = shares / 3;
        (uint256 payoutId, ) = _redeemToReady(dave, part, 1, dave);
        assertEq(shareToken.balanceOf(dave), shares - part);
        assertEq(connector.allocatedShares(), shares - part);
        assertEq(vault.balanceOf(address(connector)), shares - part);
        assertEq(shareToken.totalSupply(), connector.allocatedShares());
        _assertState(payoutId, EvmTronConnector.PayoutState.Ready);
        _assertBacked();
    }

    /// @dev The vault lets anyone claim for a receiver. The connector then
    ///      works the proceeds out the way the vault did.
    function testClaimPayoutAfterSomeoneElseClaimedTheVaultRequest() public {
        (uint256 redeemId, uint256 messageIndex) = _tronRedeem(dave, shares, 900 * ONE, dave);
        _relayToBase(messageIndex);
        _cycle();
        vm.prank(stranger);
        uint256 claimed = vault.claim(connector.getPayout(redeemId).vaultRequestId);
        assertEq(usdc.balanceOf(address(connector)), claimed);
        assertEq(connector.pendingPayoutAssets(), 0);

        connector.claimPayout(redeemId);
        assertEq(connector.getPayout(redeemId).assets, claimed);
        assertEq(connector.pendingPayoutAssets(), claimed);
        _assertBacked();

        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.claimPayout(redeemId);
    }

    /*//////////////////////////////////////////////////////////////
                         WHO MAY BRIDGE, AND AT WHAT
    //////////////////////////////////////////////////////////////*/

    function testKeeperCannotGoBelowTheUsersMinimum() public {
        (uint256 payoutId, ) = _redeemToReady(dave, shares, 950 * ONE, dave);
        vm.deal(keeper, 1 ether);
        vm.startPrank(keeper);
        vm.expectRevert(abi.encodeWithSelector(EvmTronConnector.BelowMinimum.selector, 950 * ONE - 1, 950 * ONE));
        connector.settlePayout{value: BASE_FEE}(payoutId, 950 * ONE - 1);

        vm.expectRevert(abi.encodeWithSelector(EvmTronConnector.WrongFee.selector, BASE_FEE - 1, BASE_FEE));
        connector.settlePayout{value: BASE_FEE - 1}(payoutId, 950 * ONE);
        vm.expectRevert(abi.encodeWithSelector(EvmTronConnector.WrongFee.selector, BASE_FEE + 1, BASE_FEE));
        connector.settlePayout{value: BASE_FEE + 1}(payoutId, 950 * ONE);

        connector.settlePayout{value: BASE_FEE}(payoutId, 950 * ONE);
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.settlePayout{value: BASE_FEE}(payoutId, 950 * ONE);
        vm.stopPrank();
    }

    /// @dev Without a keeper the payout still leaves: after the window anyone
    ///      may create the order, and only at the price the user accepted.
    function testAnyoneMaySettleAfterTheKeeperWindowAtExactlyTheMinimum() public {
        (uint256 payoutId, ) = _redeemToReady(dave, shares, 950 * ONE, dave);
        uint256 opensAt = block.timestamp + KEEPER_WINDOW;
        vm.deal(stranger, 1 ether);
        vm.startPrank(stranger, stranger);

        vm.expectRevert(abi.encodeWithSelector(EvmTronConnector.KeeperWindowActive.selector, opensAt));
        connector.settlePayout{value: BASE_FEE}(payoutId, 950 * ONE);

        vm.warp(opensAt - 1);
        vm.expectRevert(abi.encodeWithSelector(EvmTronConnector.KeeperWindowActive.selector, opensAt));
        connector.settlePayout{value: BASE_FEE}(payoutId, 950 * ONE);

        vm.warp(opensAt);
        // not below the floor, and not so far above it that no taker would fill
        vm.expectRevert(
            abi.encodeWithSelector(EvmTronConnector.TakeAmountNotMinimum.selector, 950 * ONE - 1, 950 * ONE)
        );
        connector.settlePayout{value: BASE_FEE}(payoutId, 950 * ONE - 1);
        vm.expectRevert(
            abi.encodeWithSelector(EvmTronConnector.TakeAmountNotMinimum.selector, 1_000_000 * ONE, 950 * ONE)
        );
        connector.settlePayout{value: BASE_FEE}(payoutId, 1_000_000 * ONE);

        bytes32 orderId = connector.settlePayout{value: BASE_FEE}(payoutId, 950 * ONE);
        vm.stopPrank();
        assertEq(connector.getPayout(payoutId).feePayer, stranger);
        _fillPayout(baseDlnSource.getOrder(orderId), 950 * ONE);
        assertEq(usdt.balanceOf(dave), 950 * ONE);
    }

    function testRemovingTheKeeperLeavesThePublicPath() public {
        vm.prank(owner);
        connector.setKeeper(address(0));
        (uint256 payoutId, ) = _redeemToReady(dave, shares, 950 * ONE, dave);
        vm.warp(block.timestamp + KEEPER_WINDOW);
        IDlnDestination.Order memory order = _settle(stranger, payoutId, 950 * ONE);
        _fillPayout(order, 950 * ONE);
        assertEq(usdt.balanceOf(dave), 950 * ONE);
    }

    function testSettleRejectsAnOrderThatDidNotTakeTheMoney() public {
        (uint256 payoutId, ) = _redeemToReady(dave, shares, 950 * ONE, dave);
        baseDlnSource.setPullShortfall(1);
        vm.deal(keeper, 1 ether);
        vm.prank(keeper);
        vm.expectRevert(EvmTronConnector.OrderNotFunded.selector);
        connector.settlePayout{value: BASE_FEE}(payoutId, 950 * ONE);
    }

    /*//////////////////////////////////////////////////////////////
                       UNFILLED PAYOUT: CANCEL AND REOPEN
    //////////////////////////////////////////////////////////////*/

    function testUnfilledPayoutOrderIsCancelledAndReopened() public {
        (uint256 payoutId, uint256 assets) = _redeemToReady(dave, shares, 950 * ONE, erin);
        // The keeper asks for more than any taker will pay.
        IDlnDestination.Order memory order = _settle(keeper, payoutId, 2_000 * ONE);
        bytes32 orderId = DlnOrderCodec.orderId(order);

        vm.expectRevert(EvmTronConnector.OrderNotCancelled.selector);
        connector.reopenPayout(payoutId);

        // Neither the redeemer nor a stranger may cancel: only the payee or the keeper.
        vm.deal(dave, 1 ether);
        vm.prank(dave);
        vm.expectRevert(TronGateway.NotOrderReceiverOrKeeper.selector);
        gateway.cancelPayoutOrder{value: TRON_FEE}(order, 0);

        vm.deal(erin, 1 ether);
        vm.prank(erin);
        gateway.cancelPayoutOrder{value: TRON_FEE}(order, 0);
        assertEq(tronDlnDestination.takeStatus(orderId), 3);
        assertEq(tronDlnDestination.getCancel(0).beneficiary, address(connector));
        assertEq(address(gateway).balance, 0, "the cancel fee went to deBridge");

        // Sent, not yet arrived.
        vm.expectRevert(EvmTronConnector.OrderNotCancelled.selector);
        connector.reopenPayout(payoutId);

        // Base: DlnSource refunds the connector in full, fee included.
        assertTrue(_relayPayoutCancel(0));
        assertEq(usdc.balanceOf(address(connector)), assets);
        assertEq(address(connector).balance, BASE_FEE);

        vm.prank(stranger);
        connector.reopenPayout(payoutId);
        EvmTronConnector.Payout memory payout = connector.getPayout(payoutId);
        assertEq(uint8(payout.state), uint8(EvmTronConnector.PayoutState.Ready));
        assertEq(payout.orderId, bytes32(0));
        assertEq(payout.assets, assets);
        assertEq(connector.pendingPayoutAssets(), assets);
        assertEq(connector.nativeOwed(keeper), BASE_FEE);
        assertEq(connector.nativeOwedTotal(), BASE_FEE);
        _assertBacked();

        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.reopenPayout(payoutId);

        // The fee goes back to whoever paid it, wherever they want it.
        vm.prank(stranger);
        vm.expectRevert(EvmTronConnector.NothingOwed.selector);
        connector.withdrawNative(payable(stranger));
        uint256 before = carol.balance;
        vm.prank(keeper);
        connector.withdrawNative(payable(carol));
        assertEq(carol.balance, before + BASE_FEE);
        assertEq(connector.nativeOwedTotal(), 0);

        // A second order at a sane price is filled.
        order = _settle(keeper, payoutId, 960 * ONE);
        _fillPayout(order, 960 * ONE);
        assertEq(usdt.balanceOf(erin), 960 * ONE);
        _assertBacked();
    }

    function testKeeperMayCancelAStalePayoutOrder() public {
        (uint256 payoutId, uint256 assets) = _redeemToReady(dave, shares, 950 * ONE, erin);
        IDlnDestination.Order memory order = _settle(keeper, payoutId, 2_000 * ONE);

        vm.deal(keeper, 1 ether);
        vm.prank(keeper);
        gateway.cancelPayoutOrder{value: TRON_FEE}(order, 0);
        // The refund can go nowhere but back to the connector.
        assertEq(tronDlnDestination.getCancel(0).beneficiary, address(connector));
        _relayPayoutCancel(0);
        connector.reopenPayout(payoutId);
        assertEq(connector.pendingPayoutAssets(), assets);

        vm.prank(owner);
        gateway.setKeeper(address(0));
        order = _settle(keeper, payoutId, 3_000 * ONE);
        vm.prank(keeper);
        vm.expectRevert(TronGateway.NotOrderReceiverOrKeeper.selector);
        gateway.cancelPayoutOrder{value: TRON_FEE}(order, 0);
    }

    function testFilledPayoutOrderCannotBeCancelled() public {
        (uint256 payoutId, ) = _redeemToReady(dave, shares, 950 * ONE, erin);
        IDlnDestination.Order memory order = _settle(keeper, payoutId, 960 * ONE);
        _fillPayout(order, 960 * ONE);
        vm.deal(erin, 1 ether);
        vm.prank(erin);
        vm.expectRevert(MockDlnDestination.IncorrectOrderStatus.selector);
        gateway.cancelPayoutOrder{value: TRON_FEE}(order, 0);
        vm.expectRevert(EvmTronConnector.OrderNotCancelled.selector);
        connector.reopenPayout(payoutId);
        assertEq(usdt.balanceOf(erin), 960 * ONE);
    }

    /// @dev The gateway cancels on behalf of whoever the order pays, so an
    ///      order made by somebody else can only hurt its own maker.
    function testCancellingAForeignOrderThroughTheGatewayCannotTakeAnything() public {
        usdc.mint(attacker, 100 * ONE);
        vm.deal(attacker, 1 ether);
        vm.startPrank(attacker, attacker);
        usdc.approve(address(baseDlnSource), 100 * ONE);
        bytes32 orderId = baseDlnSource.createOrder{value: BASE_FEE}(
            IDlnSource.OrderCreation({
                giveTokenAddress: address(usdc),
                giveAmount: 100 * ONE,
                takeTokenAddress: abi.encodePacked(address(usdt)),
                takeAmount: 1_000_000 * ONE,
                takeChainId: TRON,
                receiverDst: abi.encodePacked(attacker),
                givePatchAuthoritySrc: attacker,
                orderAuthorityAddressDst: abi.encodePacked(address(gateway)),
                allowedTakerDst: bytes(""),
                externalCall: bytes(""),
                allowedCancelBeneficiarySrc: bytes("")
            }),
            bytes(""),
            0,
            bytes("")
        );
        IDlnDestination.Order memory order = baseDlnSource.getOrder(orderId);
        gateway.cancelPayoutOrder{value: TRON_FEE}(order, 0);
        vm.stopPrank();

        _relayPayoutCancel(0);
        // The attacker's own money came to the connector and is owed to nobody.
        assertEq(usdc.balanceOf(address(connector)), 100 * ONE);
        assertEq(connector.pendingPayoutAssets(), 0);
        _assertBacked();
    }

    /*//////////////////////////////////////////////////////////////
                             PAYOUT CONTROL
    //////////////////////////////////////////////////////////////*/

    function testOnlyTheControllerCanChangeAPayout() public {
        (uint256 payoutId, ) = _redeemToReady(dave, shares, 950 * ONE, dave);

        uint256 forged = _tronUpdatePayout(attacker, payoutId, true, attacker, 0);
        MockDeBridgeGate.Message memory message = tronGate.getMessage(forged);
        vm.expectRevert(MockCallProxy.ExternalCallFailed.selector);
        baseGate.deliver(TRON, abi.encodePacked(message.sender), address(connector), message.data);
        assertEq(connector.getPayout(payoutId).receiver, dave);
        assertFalse(connector.getPayout(payoutId).toBase);

        _relayToBase(_tronUpdatePayout(dave, payoutId, false, erin, 940 * ONE));
        EvmTronConnector.Payout memory payout = connector.getPayout(payoutId);
        assertEq(payout.receiver, erin);
        assertEq(payout.minAssetsOut, 940 * ONE);
        assertEq(payout.controller, dave, "the controller never changes");

        IDlnDestination.Order memory order = _settle(keeper, payoutId, 940 * ONE);
        assertEq(order.receiverDst, abi.encodePacked(erin));
    }

    function testPayoutUpdatesApplyInTheOrderTheyWereSent() public {
        (uint256 payoutId, ) = _redeemToReady(dave, shares, 950 * ONE, dave);
        uint256 first = _tronUpdatePayout(dave, payoutId, false, erin, 940 * ONE);
        uint256 second = _tronUpdatePayout(dave, payoutId, false, carol, 930 * ONE);

        _relayToBase(second);
        assertEq(connector.getPayout(payoutId).receiver, carol);
        // The older request arrives late: it is consumed and changes nothing.
        _relayToBase(first);
        assertEq(connector.getPayout(payoutId).receiver, carol);
        assertEq(connector.getPayout(payoutId).minAssetsOut, 930 * ONE);
        assertEq(connector.getPayout(payoutId).updateSeq, 2);
    }

    /// @dev Messages are not ordered. An update that overtakes its redemption
    ///      is refused, stays claimable, and is applied once the payout exists.
    function testUpdateThatOvertakesItsRedemptionIsAppliedLater() public {
        (uint256 redeemId, uint256 redeemMessage) = _tronRedeem(dave, shares, 950 * ONE, dave);
        uint256 updateMessage = _tronUpdatePayout(dave, redeemId, false, erin, 940 * ONE);

        MockDeBridgeGate.Message memory message = tronGate.getMessage(updateMessage);
        vm.expectRevert(MockCallProxy.ExternalCallFailed.selector);
        baseGate.deliver(TRON, abi.encodePacked(message.sender), address(connector), message.data);

        _relayToBase(redeemMessage);
        _relayToBase(updateMessage);
        assertEq(connector.getPayout(redeemId).receiver, erin);
        assertEq(connector.getPayout(redeemId).minAssetsOut, 940 * ONE);
    }

    /// @dev The way out that does not depend on DLN delivering to TRON at all.
    function testPayoutCanBeRedirectedToBase() public {
        (uint256 payoutId, uint256 assets) = _redeemToReady(dave, shares, 950 * ONE, dave);
        _relayToBase(_tronUpdatePayout(dave, payoutId, true, erin, 0));
        EvmTronConnector.Payout memory payout = connector.getPayout(payoutId);
        assertTrue(payout.toBase);
        assertEq(payout.receiver, erin);

        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EvmTronConnector.WrongFee.selector, BASE_FEE, 0));
        connector.settlePayout{value: BASE_FEE}(payoutId, 0);

        // No keeper, no window, no fee, no order.
        uint256 orders = baseDlnSource.orderCount();
        vm.prank(stranger);
        bytes32 orderId = connector.settlePayout(payoutId, 12345);
        assertEq(orderId, bytes32(0));
        assertEq(baseDlnSource.orderCount(), orders);
        assertEq(usdc.balanceOf(erin), assets);
        assertEq(usdc.balanceOf(address(connector)), 0);
        _assertState(payoutId, EvmTronConnector.PayoutState.Paid);
        assertEq(connector.pendingPayoutAssets(), 0);

        vm.prank(stranger);
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.settlePayout(payoutId, 0);
    }

    /// @dev A payout stuck in an order is redirected by updating it first and
    ///      cancelling the order second.
    function testBridgingPayoutCanBeRedirectedToBaseAfterACancel() public {
        (uint256 payoutId, uint256 assets) = _redeemToReady(dave, shares, 950 * ONE, dave);
        IDlnDestination.Order memory order = _settle(keeper, payoutId, 2_000 * ONE);

        _relayToBase(_tronUpdatePayout(dave, payoutId, true, erin, 0));
        _assertState(payoutId, EvmTronConnector.PayoutState.Bridging);

        vm.deal(dave, 1 ether);
        vm.prank(dave);
        gateway.cancelPayoutOrder{value: TRON_FEE}(order, 0);
        _relayPayoutCancel(0);
        connector.reopenPayout(payoutId);
        connector.settlePayout(payoutId, 0);
        assertEq(usdc.balanceOf(erin), assets);
    }

    function testRedirectCanBeUndone() public {
        (uint256 payoutId, ) = _redeemToReady(dave, shares, 950 * ONE, dave);
        _relayToBase(_tronUpdatePayout(dave, payoutId, true, erin, 0));
        _relayToBase(_tronUpdatePayout(dave, payoutId, false, dave, 945 * ONE));
        EvmTronConnector.Payout memory payout = connector.getPayout(payoutId);
        assertFalse(payout.toBase);
        assertEq(payout.receiver, dave);
        assertEq(payout.minAssetsOut, 945 * ONE);
        IDlnDestination.Order memory order = _settle(keeper, payoutId, 945 * ONE);
        _fillPayout(order, 945 * ONE);
        assertEq(usdt.balanceOf(dave), 945 * ONE);
    }

    function testUpdatePayoutChecksItsInputs() public {
        vm.deal(dave, 1 ether);
        vm.startPrank(dave, dave);
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        gateway.updatePayout{value: TRON_FEE}(1, false, address(0), 1);
        vm.expectRevert(TronGateway.InvalidAmount.selector);
        gateway.updatePayout{value: TRON_FEE}(1, false, dave, 0);
        vm.expectRevert(MockDeBridgeGate.TransferAmountNotCoverFees.selector);
        gateway.updatePayout{value: TRON_FEE - 1}(1, true, dave, 0);
        vm.stopPrank();
    }

    /*//////////////////////////////////////////////////////////////
                       WHEN THE VAULT WILL NOT TAKE IT
    //////////////////////////////////////////////////////////////*/

    function testRedemptionSurvivesAVaultThatRefusesRequests() public {
        vm.prank(guardian);
        vault.pause(1);

        (uint256 redeemId, uint256 messageIndex) = _tronRedeem(dave, shares, 950 * ONE, dave);
        // The message is delivered all the same, or the burned mirror would be lost.
        _relayToBase(messageIndex);
        _assertState(redeemId, EvmTronConnector.PayoutState.Received);
        assertEq(connector.allocatedShares(), 0);
        assertEq(connector.queuedRedeemShares(), shares);
        assertEq(vault.balanceOf(address(connector)), shares);
        _assertBacked();

        vm.expectRevert(abi.encodeWithSelector(IEpochVault.DomainPaused.selector, uint8(1)));
        connector.retryRedeem(redeemId);
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.claimPayout(redeemId);

        vm.prank(admin);
        vault.unpause(1);
        vm.prank(stranger);
        connector.retryRedeem(redeemId);
        _assertState(redeemId, EvmTronConnector.PayoutState.Requested);
        assertEq(connector.queuedRedeemShares(), 0);
        assertEq(vault.balanceOf(address(connector)), 0);
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.retryRedeem(redeemId);

        _cycle();
        IDlnDestination.Order memory order = _settle(keeper, redeemId, 960 * ONE);
        _fillPayout(order, 960 * ONE);
        assertEq(usdt.balanceOf(dave), 960 * ONE);
        _assertBacked();
    }

    /// @dev A redemption so small that it is worth nothing at the clearing
    ///      price ends without a payout instead of blocking anything.
    function testRedemptionWorthNothingEndsCleanly() public {
        vm.prank(owner);
        gateway.setMinRedeemShares(1);
        (uint256 redeemId, uint256 messageIndex) = _tronRedeem(dave, 1, 1, dave);
        _relayToBase(messageIndex);
        uint256 vaultRequestId = connector.getPayout(redeemId).vaultRequestId;

        // A small loss in the strategy takes the bid below one before clearing.
        vm.startPrank(executor);
        vault.pushToAgent(600 * ONE);
        hubAgent.allocate(600 * ONE);
        vm.stopPrank();
        _advance(60);
        _loss(hubSource, address(hubStrategy), ONE / 2);
        _cycle();
        assertLt(vault.getEpoch(vault.getRequest(vaultRequestId).epoch).priceRedeem, WAD, "bid is below one");

        connector.claimPayout(redeemId);
        EvmTronConnector.Payout memory payout = connector.getPayout(redeemId);
        assertEq(payout.assets, 0);
        assertEq(uint8(payout.state), uint8(EvmTronConnector.PayoutState.Paid));
        assertEq(connector.pendingPayoutAssets(), 0);
        _assertBacked();

        vm.deal(keeper, 1 ether);
        vm.prank(keeper);
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.settlePayout{value: BASE_FEE}(redeemId, 1);
    }

    /*//////////////////////////////////////////////////////////////
                          GATEWAY INPUT CHECKS
    //////////////////////////////////////////////////////////////*/

    function testRequestRedeemChecksItsInputs() public {
        vm.deal(dave, 1 ether);
        vm.startPrank(dave, dave);
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        gateway.requestRedeem{value: TRON_FEE}(shares, 1, address(0));

        vm.expectRevert(abi.encodeWithSelector(TronGateway.AmountBelowMinimum.selector, ONE - 1, ONE));
        gateway.requestRedeem{value: TRON_FEE}(ONE - 1, 1, dave);

        vm.expectRevert(TronGateway.InvalidAmount.selector);
        gateway.requestRedeem{value: TRON_FEE}(shares, 0, dave);

        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, dave, shares, shares + 1)
        );
        gateway.requestRedeem{value: TRON_FEE}(shares + 1, 1, dave);

        // the message fee is the caller's to pay; without it nothing is burned
        vm.expectRevert(MockDeBridgeGate.TransferAmountNotCoverFees.selector);
        gateway.requestRedeem{value: TRON_FEE - 1}(shares, 1, dave);
        vm.stopPrank();
        assertEq(shareToken.balanceOf(dave), shares);
    }

    function testOnlyTheHolderCanRedeemItsMirror() public {
        vm.deal(attacker, 1 ether);
        vm.prank(attacker, attacker);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, attacker, 0, shares));
        gateway.requestRedeem{value: TRON_FEE}(shares, 1, attacker);

        // the mirror is an ordinary token: whoever it is transferred to redeems it
        vm.prank(dave);
        shareToken.transfer(erin, shares);
        (uint256 redeemId, uint256 messageIndex) = _tronRedeem(erin, shares, 1, erin);
        _relayToBase(messageIndex);
        assertEq(connector.getPayout(redeemId).controller, erin);
    }

    function testExecutionRewardOfARedemptionIsForwarded() public {
        vm.deal(dave, 1 ether);
        vm.prank(dave, dave);
        gateway.requestRedeem{value: TRON_FEE + 9_000_000}(shares, 1, dave);
        assertEq(tronGate.getMessage(0).executionFee, 9_000_000);
        assertEq(address(gateway).balance, 0);
    }

    /*//////////////////////////////////////////////////////////////
                         LEAVING IS NEVER PAUSED
    //////////////////////////////////////////////////////////////*/

    /// @dev The gateway has no pause at all, and the connector's pause stops
    ///      new deposits and nothing else.
    function testLeavingWorksWhileDepositsArePaused() public {
        // a deposit caught in flight, to be refunded under the pause
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        (, IDlnDestination.Order memory depositOrder) = _tronDeposit(erin, 200 * ONE, 199 * ONE, deadline, erin);

        vm.prank(owner);
        connector.pause();

        // redeem end to end, including a cancelled order and a changed minimum
        (uint256 payoutId, ) = _redeemToReady(dave, shares, 950 * ONE, dave);
        IDlnDestination.Order memory order = _settle(keeper, payoutId, 2_000 * ONE);
        vm.deal(dave, 1 ether);
        vm.prank(dave);
        gateway.cancelPayoutOrder{value: TRON_FEE}(order, 0);
        _relayPayoutCancel(0);
        connector.reopenPayout(payoutId);
        _relayToBase(_tronUpdatePayout(dave, payoutId, false, dave, 940 * ONE));
        order = _settle(keeper, payoutId, 955 * ONE);
        _fillPayout(order, 955 * ONE);
        assertEq(usdt.balanceOf(dave), 955 * ONE);

        // refund of the unfilled deposit
        _relayDepositCancel(_cancelDeposit(depositOrder));
        assertEq(usdt.balanceOf(erin), 200 * ONE);
    }

    /*//////////////////////////////////////////////////////////////
                                  FUZZ
    //////////////////////////////////////////////////////////////*/

    function testFuzzRedeemPaysTheVaultProceeds(uint256 redeemBps, uint256 quoteBps) public {
        redeemBps = bound(redeemBps, 100, 10_000);
        quoteBps = bound(quoteBps, 9_000, 10_000);
        uint256 burn = (shares * redeemBps) / 10_000;
        if (burn < ONE) burn = ONE;

        (uint256 redeemId, uint256 messageIndex) = _tronRedeem(dave, burn, 1, dave);
        _relayToBase(messageIndex);
        uint256 vaultRequestId = connector.getPayout(redeemId).vaultRequestId;
        _cycle();
        connector.claimPayout(redeemId);
        uint256 assets = connector.getPayout(redeemId).assets;
        assertEq(assets, (burn * vault.getEpoch(vault.getRequest(vaultRequestId).epoch).priceRedeem) / WAD);
        assertEq(usdc.balanceOf(address(connector)), assets);

        uint256 quote = (assets * quoteBps) / 10_000;
        IDlnDestination.Order memory order = _settle(keeper, redeemId, quote);
        _fillPayout(order, quote);

        assertEq(usdt.balanceOf(dave), quote);
        assertEq(shareToken.totalSupply(), shares - burn);
        assertEq(connector.allocatedShares(), shares - burn);
        assertEq(vault.balanceOf(address(connector)), shares - burn);
        assertEq(usdc.balanceOf(address(connector)), 0);
        assertEq(connector.pendingPayoutAssets(), 0);
        _assertBacked();
    }
}
