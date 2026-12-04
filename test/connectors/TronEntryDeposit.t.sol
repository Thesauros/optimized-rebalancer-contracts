// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IEpochVault} from "../../contracts/tick/interfaces/IEpochVault.sol";
import {TronGateway} from "../../contracts/connectors/TronGateway.sol";
import {EvmTronConnector} from "../../contracts/connectors/EvmTronConnector.sol";
import {DeBridgePeer} from "../../contracts/connectors/base/DeBridgePeer.sol";
import {IDlnDestination} from "../../contracts/connectors/interfaces/IDlnDestination.sol";
import {IDlnSource} from "../../contracts/connectors/interfaces/IDlnSource.sol";
import {ConnectorCodec, ITronDepositHook} from "../../contracts/connectors/libraries/ConnectorCodec.sol";
import {TronEntryHarness} from "./TronEntryHarness.sol";
import {
    DlnOrderCodec,
    MockDeBridgeGate,
    MockDlnDestination,
    MockExternalCallAdapter
} from "./mocks/MockDeBridge.sol";

contract TronEntryDepositTest is TronEntryHarness {
    /*//////////////////////////////////////////////////////////////
                               HAPPY PATH
    //////////////////////////////////////////////////////////////*/

    function testDepositReachesTheVaultAndMintsTheMirror() public {
        uint256 assets = 1_000 * ONE;
        uint256 minBase = 997 * ONE;
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        (bytes32 ref, IDlnDestination.Order memory order) = _tronDeposit(dave, assets, minBase, deadline, dave);

        // TRON: the user's wallet dealt with DlnSource only. The gateway took
        // no part and holds nothing.
        assertEq(usdt.balanceOf(dave), 0);
        assertEq(usdt.balanceOf(address(tronDlnSource)), assets);
        assertEq(address(tronDlnSource).balance, TRON_FEE);
        assertEq(usdt.balanceOf(address(gateway)), 0);
        assertEq(address(gateway).balance, 0);

        // The order can only be delivered into the connector's hook, only the
        // connector can cancel it, and a cancel can only refund the user.
        assertEq(order.giveChainId, TRON);
        assertEq(order.takeChainId, BASE);
        assertEq(order.makerSrc, abi.encodePacked(dave));
        assertEq(order.giveTokenAddress, abi.encodePacked(address(usdt)));
        assertEq(order.giveAmount, assets - (assets * 4) / 10_000);
        assertEq(order.takeTokenAddress, abi.encodePacked(address(usdc)));
        assertEq(order.takeAmount, minBase);
        assertEq(order.receiverDst, abi.encodePacked(address(connector)));
        assertEq(order.orderAuthorityAddressDst, abi.encodePacked(address(connector)));
        assertEq(order.allowedCancelBeneficiarySrc, abi.encodePacked(dave));
        assertEq(order.givePatchAuthoritySrc, abi.encodePacked(dave));
        assertEq(order.allowedTakerDst.length, 0);
        assertEq(order.externalCall, connector.depositHook(HOOK_GAS, ref, dave, deadline));
        assertEq(uint8(order.externalCall[0]), 1, "envelope version byte");

        // Base: a taker delivers and the hook queues the money in the vault.
        uint256 delivered = 998 * ONE;
        uint256 depositId = _fillDeposit(order, delivered);
        assertEq(depositId, 1);
        EvmTronConnector.DepositRecord memory record = connector.getDeposit(depositId);
        assertEq(uint8(record.state), uint8(EvmTronConnector.DepositState.Queued));
        assertEq(record.receiver, dave);
        assertEq(record.assets, delivered);
        assertEq(record.ref, ref);
        assertEq(connector.pendingDepositAssets(), delivered);
        assertEq(usdc.balanceOf(address(connector)), 0, "the connector keeps no asset");
        assertEq(usdc.allowance(address(connector), address(vault)), 0);

        IEpochVault.Request memory request = vault.getRequest(record.vaultRequestId);
        assertEq(request.owner, address(connector));
        assertEq(request.receiver, address(connector));
        assertEq(request.amount, delivered);
        assertEq(uint8(request.kind), uint8(IEpochVault.RequestKind.Deposit));
        assertEq(shareToken.totalSupply(), 0);

        // The epoch clears; the connector collects the shares and reports them.
        _cycle();
        uint256 expectedShares = _depositShares(record.vaultRequestId);
        assertGt(expectedShares, 0);
        uint256 messageIndex = _finalize(depositId);
        assertEq(connector.allocatedShares(), expectedShares);
        assertEq(connector.pendingDepositAssets(), 0);
        assertEq(vault.balanceOf(address(connector)), expectedShares);
        assertEq(uint8(connector.getDeposit(depositId).state), uint8(EvmTronConnector.DepositState.Finalized));
        assertEq(connector.getDeposit(depositId).shares, expectedShares);
        assertEq(shareToken.totalSupply(), 0, "nothing is minted before the message arrives");
        _assertBacked();

        vm.expectEmit(true, true, false, true, address(gateway));
        emit TronGateway.DepositFinalized(ref, dave, expectedShares);
        _relayToTron(messageIndex);
        assertEq(shareToken.balanceOf(dave), expectedShares);
        assertEq(shareToken.totalSupply(), connector.allocatedShares());
        _assertBacked();
    }

    function testEverythingTheTakerDeliversIsDeposited() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 1_000 * ONE, 990 * ONE, dave);
        uint256 depositId = _fillDeposit(order, 999 * ONE);
        assertEq(connector.getDeposit(depositId).assets, 999 * ONE);
        assertEq(usdc.balanceOf(address(baseDlnDestination.externalCallAdapter().defaultExecutor())), 0);
        assertEq(usdc.balanceOf(address(connector)), 0);
        assertEq(usdc.balanceOf(dave), 0, "nothing was left for the fallback address");
    }

    function testReceiverMayDifferFromDepositor() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 300 * ONE, 299 * ONE, erin);
        uint256 depositId = _fillDeposit(order, 299 * ONE);
        _cycle();
        _relayToTron(_finalize(depositId));
        assertEq(shareToken.balanceOf(dave), 0);
        assertEq(shareToken.balanceOf(erin), connector.allocatedShares());
    }

    /// @dev The executor gives the hook exactly the gas the order names, so
    ///      the hook has to fit with room to spare: a first deposit writes
    ///      the most storage, and the live asset costs more than the test one.
    function testHookFitsItsGasAllowance() public {
        usdc.mint(stranger, 998 * ONE);
        vm.startPrank(stranger);
        usdc.approve(address(connector), 998 * ONE);
        vm.cool(address(connector));
        vm.cool(address(vault));
        vm.cool(address(usdc));
        uint256 gasBefore = gasleft();
        connector.onDeposit(bytes32(uint256(1)), dave, uint64(block.timestamp) + 1);
        uint256 used = gasBefore - gasleft();
        vm.stopPrank();
        emit log_named_uint("first onDeposit, cold storage, gas", used);
        assertLt(used, (uint256(HOOK_GAS) * 6) / 10, "hook too close to its gas allowance");
    }

    /*//////////////////////////////////////////////////////////////
                       WHAT A FULFILMENT CAN DO
    //////////////////////////////////////////////////////////////*/

    /// @dev A fulfilment proves nothing about the source chain. An order that
    ///      was never created anywhere, carrying a real deposit's reference,
    ///      is just the attacker depositing its own money.
    function testForgedFulfilmentOnlyDepositsItsOwnMoney() public {
        (bytes32 ref, IDlnDestination.Order memory realOrder) = _tronDeposit(dave, 1_000 * ONE, 997 * ONE, dave);

        IDlnDestination.Order memory forged = IDlnDestination.Order({
            makerOrderNonce: 777,
            makerSrc: abi.encodePacked(attacker),
            giveChainId: TRON,
            giveTokenAddress: abi.encodePacked(address(usdt)),
            giveAmount: 1_000_000 * ONE,
            takeChainId: BASE,
            takeTokenAddress: abi.encodePacked(address(usdc)),
            takeAmount: 50 * ONE,
            receiverDst: abi.encodePacked(address(connector)),
            givePatchAuthoritySrc: abi.encodePacked(attacker),
            orderAuthorityAddressDst: abi.encodePacked(attacker),
            allowedTakerDst: bytes(""),
            allowedCancelBeneficiarySrc: bytes(""),
            externalCall: connector.depositHook(HOOK_GAS, ref, attacker, uint64(block.timestamp) + DEPOSIT_TTL)
        });
        usdc.mint(attacker, 50 * ONE);
        vm.startPrank(attacker, attacker);
        usdc.approve(address(baseDlnDestination), 50 * ONE);
        baseDlnDestination.fulfillOrder(forged, 50 * ONE, DlnOrderCodec.orderId(forged), "", attacker, attacker);
        vm.stopPrank();

        // It became a deposit of its own, for exactly what was paid.
        assertEq(connector.getDeposit(1).receiver, attacker);
        assertEq(connector.getDeposit(1).assets, 50 * ONE);

        // The real order is untouched and still fills.
        uint256 realId = _fillDeposit(realOrder, 998 * ONE);
        assertEq(realId, 2);
        assertEq(connector.getDeposit(2).receiver, dave);
        assertEq(connector.getDeposit(2).assets, 998 * ONE);

        _cycle();
        uint256[] memory ids = new uint256[](2);
        ids[0] = 1;
        ids[1] = 2;
        _relayToTron(_finalize(ids));

        assertEq(shareToken.balanceOf(attacker), _depositShares(connector.getDeposit(1).vaultRequestId));
        assertEq(shareToken.balanceOf(dave), _depositShares(connector.getDeposit(2).vaultRequestId));
        assertEq(shareToken.totalSupply(), connector.allocatedShares());
        _assertBacked();
    }

    /// @dev The hook is open to anyone for the same reason: it spends only the
    ///      caller's own allowance.
    function testAnyoneCanDepositDirectlyOnBase() public {
        usdc.mint(stranger, 40 * ONE);
        vm.startPrank(stranger);
        usdc.approve(address(connector), 40 * ONE);
        uint256 id = connector.onDeposit(bytes32("direct"), erin, uint64(block.timestamp) + 1);
        vm.stopPrank();
        assertEq(connector.getDeposit(id).assets, 40 * ONE);

        _cycle();
        _relayToTron(_finalize(id));
        assertEq(shareToken.balanceOf(erin), connector.allocatedShares());
        _assertBacked();
    }

    function testOnDepositChecksItsInputs() public {
        usdc.mint(stranger, 40 * ONE);
        vm.startPrank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EvmTronConnector.AmountOutOfRange.selector, 0, CONNECTOR_MIN_DEPOSIT));
        connector.onDeposit(bytes32(0), erin, uint64(block.timestamp) + 1);

        usdc.approve(address(connector), 40 * ONE);
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        connector.onDeposit(bytes32(0), address(0), uint64(block.timestamp) + 1);
        vm.expectRevert(EvmTronConnector.DeadlineExpired.selector);
        connector.onDeposit(bytes32(0), erin, uint64(block.timestamp) - 1);
        vm.stopPrank();
    }

    /// @dev With delayed execution forbidden in the envelope, the fulfilment
    ///      entry point that would park the money in deBridge's adapter is closed.
    function testHookedOrderCannotBeFulfilledWithoutRunningTheHook() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 1_000 * ONE, 997 * ONE, dave);
        bytes32 orderId = DlnOrderCodec.orderId(order);
        usdc.mint(taker, 998 * ONE);
        vm.startPrank(taker, taker);
        usdc.approve(address(baseDlnDestination), 998 * ONE);
        vm.expectRevert(MockExternalCallAdapter.DisabledDelayedExecution.selector);
        baseDlnDestination.fulfillOrder(order, 998 * ONE, orderId, "", taker);
        vm.stopPrank();
        assertEq(baseDlnDestination.takeStatus(orderId), 0);
    }

    /*//////////////////////////////////////////////////////////////
                    A REFUSED DEPOSIT STAYS AN OPEN ORDER
    //////////////////////////////////////////////////////////////*/

    function testPausedConnectorRefusesTheFillAndTakesItAfterUnpause() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 1_000 * ONE, 997 * ONE, dave);
        vm.prank(owner);
        connector.pause();
        _fillDepositExpectRevert(
            order,
            998 * ONE,
            _hookFailure(order, abi.encodeWithSelector(Pausable.EnforcedPause.selector))
        );
        assertEq(connector.depositCount(), 0);

        vm.prank(owner);
        connector.unpause();
        uint256 depositId = _fillDeposit(order, 998 * ONE);
        assertEq(connector.getDeposit(depositId).assets, 998 * ONE);
    }

    function testFillBelowTheConnectorMinimumIsRefused() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 10 * ONE, 4 * ONE, dave);
        _fillDepositExpectRevert(
            order,
            4 * ONE,
            _hookFailure(
                order,
                abi.encodeWithSelector(EvmTronConnector.AmountOutOfRange.selector, 4 * ONE, CONNECTOR_MIN_DEPOSIT)
            )
        );
    }

    function testFillAboveTheCapIsRefused() public {
        _depositAndMint(dave, 600 * ONE, 600 * ONE);
        uint256 backing = connector.allocatedShares();
        vm.prank(owner);
        connector.setDepositLimits(CONNECTOR_MIN_DEPOSIT, backing + 100 * ONE);

        (, IDlnDestination.Order memory order) = _tronDeposit(erin, 200 * ONE, 150 * ONE, erin);
        _fillDepositExpectRevert(
            order,
            150 * ONE,
            _hookFailure(
                order,
                abi.encodeWithSelector(
                    EvmTronConnector.DepositCapExceeded.selector,
                    backing + 150 * ONE,
                    backing + 100 * ONE
                )
            )
        );
        // The cap counts money in the queue as well as money already in shares.
        (, IDlnDestination.Order memory small) = _tronDeposit(erin, 100 * ONE, 60 * ONE, erin);
        _fillDeposit(small, 60 * ONE);
        _fillDepositExpectRevert(
            order,
            150 * ONE,
            _hookFailure(
                order,
                abi.encodeWithSelector(
                    EvmTronConnector.DepositCapExceeded.selector,
                    backing + 60 * ONE + 150 * ONE,
                    backing + 100 * ONE
                )
            )
        );
    }

    function testVaultThatRefusesDepositsRefusesTheFill() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 1_000 * ONE, 997 * ONE, dave);
        vm.prank(guardian);
        vault.pause(0);
        _fillDepositExpectRevert(
            order,
            998 * ONE,
            _hookFailure(order, abi.encodeWithSelector(IEpochVault.DomainPaused.selector, uint8(0)))
        );
        assertEq(usdc.balanceOf(address(connector)), 0);
    }

    function testFillAfterTheDeadlineIsRefused() public {
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 1_000 * ONE, 997 * ONE, deadline, dave);
        vm.warp(deadline);
        // exactly at the deadline a fill is still valid ...
        uint256 snapshot = vm.snapshotState();
        _fillDeposit(order, 998 * ONE);
        vm.revertToState(snapshot);
        // ... and one second later it is not
        vm.warp(deadline + 1);
        _fillDepositExpectRevert(
            order,
            998 * ONE,
            _hookFailure(order, abi.encodeWithSelector(EvmTronConnector.DeadlineExpired.selector))
        );
    }

    /*//////////////////////////////////////////////////////////////
                       UNFILLED ORDER: CANCEL AND REFUND
    //////////////////////////////////////////////////////////////*/

    function testUnfilledDepositIsCancelledAfterTheDeadlineAndRefundedByDln() public {
        uint256 assets = 500 * ONE;
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        (bytes32 ref, IDlnDestination.Order memory order) = _tronDeposit(dave, assets, 499 * ONE, deadline, dave);
        bytes32 orderId = DlnOrderCodec.orderId(order);
        vm.deal(stranger, 1 ether);

        // Not before the deadline, and not at it: a fill is still valid then.
        vm.prank(stranger);
        vm.expectRevert(EvmTronConnector.DeadlineNotReached.selector);
        connector.cancelDepositOrder{value: BASE_FEE}(order, 0);
        vm.warp(deadline);
        vm.prank(stranger);
        vm.expectRevert(EvmTronConnector.DeadlineNotReached.selector);
        connector.cancelDepositOrder{value: BASE_FEE}(order, 0);

        vm.warp(deadline + 1);
        // The gate fee is the caller's to pay.
        vm.prank(stranger);
        vm.expectRevert(MockDlnDestination.TransferAmountNotCoverFees.selector);
        connector.cancelDepositOrder{value: BASE_FEE - 1}(order, 0);

        vm.expectEmit(true, true, false, true, address(connector));
        emit EvmTronConnector.DepositOrderCancelRequested(orderId, ref, stranger);
        vm.prank(stranger);
        connector.cancelDepositOrder{value: BASE_FEE}(order, 0);
        assertEq(baseDlnDestination.takeStatus(orderId), 3, "order is marked cancelled on Base");
        assertEq(baseDlnDestination.getCancel(0).beneficiary, dave, "the refund can only go to the user");
        assertEq(address(connector).balance, 0, "the cancel fee went to deBridge");

        // A cancelled order cannot be filled any more.
        usdc.mint(taker, 499 * ONE);
        vm.startPrank(taker, taker);
        usdc.approve(address(baseDlnDestination), 499 * ONE);
        vm.expectRevert(MockDlnDestination.IncorrectOrderStatus.selector);
        baseDlnDestination.fulfillOrder(order, 499 * ONE, orderId, "", taker, taker);
        vm.stopPrank();

        // TRON: DlnSource refunds the full amount and the order fee to the user.
        uint256 nativeBefore = dave.balance;
        assertTrue(_relayDepositCancel(0));
        assertEq(usdt.balanceOf(dave), assets);
        assertEq(dave.balance, nativeBefore + TRON_FEE);
        assertEq(usdt.balanceOf(address(tronDlnSource)), 0);
        assertEq(usdt.balanceOf(address(gateway)), 0);
    }

    /// @dev A filled order cannot be cancelled, so a deposit is never both in
    ///      the vault and refunded.
    function testFilledDepositCannotBeCancelled() public {
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 500 * ONE, 499 * ONE, deadline, dave);
        _fillDeposit(order, 499 * ONE);
        vm.warp(deadline + 1);
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        vm.expectRevert(MockDlnDestination.IncorrectOrderStatus.selector);
        connector.cancelDepositOrder{value: BASE_FEE}(order, 0);

        // The taker unlocks the give side on TRON. Nothing is left to refund.
        assertTrue(tronDlnSource.mockClaimUnlock(DlnOrderCodec.orderId(order), taker));
        assertFalse(tronDlnSource.mockClaimCancel(DlnOrderCodec.orderId(order), dave));
        assertEq(usdt.balanceOf(dave), 0);
    }

    function testRefundGoesToTheAccountTheOrderNames() public {
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        usdt.mint(dave, 300 * ONE);
        vm.deal(dave, TRON_FEE);
        vm.startPrank(dave, dave);
        usdt.approve(address(tronDlnSource), 300 * ONE);
        // dave pays, erin receives the mirror, carol is refunded on a cancel
        bytes32 orderId = tronDlnSource.createOrder{value: TRON_FEE}(
            gateway.depositOrder(300 * ONE, 299 * ONE, deadline, erin, carol, bytes32("gift")),
            bytes(""),
            0,
            bytes("")
        );
        vm.stopPrank();

        vm.warp(deadline + 1);
        _cancelDeposit(tronDlnSource.getOrder(orderId));
        _relayDepositCancel(0);
        assertEq(usdt.balanceOf(carol), 300 * ONE);
        assertEq(usdt.balanceOf(dave), 0);
    }

    /// @dev deBridge governance may cancel an unfilled order early. The refund
    ///      still reaches the account the order names and nobody else.
    function testGovernanceCancelBeforeTheDeadlineStillRefundsTheUser() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 500 * ONE, 499 * ONE, dave);
        baseDlnDestination.setDelegatedCanceller(stranger);
        vm.deal(stranger, 1 ether);
        vm.startPrank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(MockDlnDestination.AllowOnlyForBeneficiary.selector, abi.encodePacked(dave))
        );
        baseDlnDestination.sendEvmOrderCancel{value: BASE_FEE}(order, stranger, 0);
        baseDlnDestination.sendEvmOrderCancel{value: BASE_FEE}(order, dave, 0);
        vm.stopPrank();

        assertTrue(_relayDepositCancel(0));
        assertEq(usdt.balanceOf(dave), 500 * ONE);
    }

    /*//////////////////////////////////////////////////////////////
                  ORDERS MADE BY OTHER TOOLING, AND FORGERIES
    //////////////////////////////////////////////////////////////*/

    function _envelope(
        address fallbackAddress,
        bool allowDelayed,
        bool requireSuccess,
        address to,
        uint32 txGas,
        bytes memory callData
    ) internal pure returns (bytes memory) {
        return
            abi.encodePacked(
                uint8(1),
                abi.encode(
                    ConnectorCodec.ExternalCallEnvelopeV1({
                        fallbackAddress: fallbackAddress,
                        executorAddress: address(0),
                        executionFee: 0,
                        allowDelayedExecution: allowDelayed,
                        requireSuccessfulExecution: requireSuccess,
                        payload: abi.encode(
                            ConnectorCodec.ExternalCallPayload({to: to, txGas: txGas, callData: callData})
                        )
                    })
                )
            );
    }

    function _createRawOrder(
        address user,
        uint256 assets,
        bytes memory externalCall,
        bytes memory authority,
        bytes memory cancelBeneficiary
    ) internal returns (IDlnDestination.Order memory order) {
        usdt.mint(user, assets);
        vm.deal(user, user.balance + TRON_FEE);
        vm.startPrank(user, user);
        usdt.approve(address(tronDlnSource), assets);
        bytes32 orderId = tronDlnSource.createOrder{value: TRON_FEE}(
            IDlnSource.OrderCreation({
                giveTokenAddress: address(usdt),
                giveAmount: assets,
                takeTokenAddress: abi.encodePacked(address(usdc)),
                takeAmount: assets - ONE,
                takeChainId: BASE,
                receiverDst: abi.encodePacked(address(connector)),
                givePatchAuthoritySrc: user,
                orderAuthorityAddressDst: authority,
                allowedTakerDst: bytes(""),
                externalCall: externalCall,
                allowedCancelBeneficiarySrc: cancelBeneficiary
            }),
            bytes(""),
            0,
            bytes("")
        );
        vm.stopPrank();
        order = tronDlnSource.getOrder(orderId);
    }

    /// @dev An order built elsewhere, the way the deBridge API builds one: its
    ///      own fallback address, no gas figure, no cancel beneficiary. It is
    ///      filled like any other, and when cancelled it refunds its maker.
    function testOrderBuiltByOtherToolingIsFilledAndCancellable() public {
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        bytes memory hook = _envelope(
            erin,
            false,
            true,
            address(connector),
            0,
            abi.encodeCall(ITronDepositHook.onDeposit, (bytes32("api"), dave, deadline))
        );
        (bytes32 ref, address receiver, uint64 readDeadline) = connector.decodeDepositHook(hook);
        assertEq(ref, bytes32("api"));
        assertEq(receiver, dave);
        assertEq(readDeadline, deadline);

        IDlnDestination.Order memory filled = _createRawOrder(
            dave,
            200 * ONE,
            hook,
            abi.encodePacked(address(connector)),
            bytes("")
        );
        uint256 depositId = _fillDeposit(filled, 199 * ONE);
        assertEq(connector.getDeposit(depositId).receiver, dave);

        IDlnDestination.Order memory unfilled = _createRawOrder(
            dave,
            300 * ONE,
            hook,
            abi.encodePacked(address(connector)),
            bytes("")
        );
        vm.warp(deadline + 1);
        _cancelDeposit(unfilled);
        assertEq(baseDlnDestination.getCancel(0).beneficiary, dave, "refund falls back to the maker");
        _relayDepositCancel(0);
        assertEq(usdt.balanceOf(dave), 300 * ONE);
    }

    function testCancelRefusesOrdersThatAreNotDepositsHere() public {
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        bytes memory good = abi.encodeCall(ITronDepositHook.onDeposit, (bytes32("x"), dave, deadline));
        bytes memory connectorAuthority = abi.encodePacked(address(connector));
        vm.warp(deadline + 1);
        vm.deal(stranger, 10 ether);

        // no hook at all
        _expectCancelRevert(
            _createRawOrder(dave, 100 * ONE, bytes(""), connectorAuthority, bytes("")),
            ConnectorCodec.InvalidHook.selector
        );
        // a hook that calls something else on the connector
        _expectCancelRevert(
            _createRawOrder(
                dave,
                100 * ONE,
                _envelope(dave, false, true, address(connector), 0, abi.encodeWithSignature("pause()")),
                connectorAuthority,
                bytes("")
            ),
            ConnectorCodec.InvalidHook.selector
        );
        // the right call on another contract
        _expectCancelRevert(
            _createRawOrder(
                dave,
                100 * ONE,
                _envelope(dave, false, true, address(vault), 0, good),
                connectorAuthority,
                bytes("")
            ),
            ConnectorCodec.InvalidHook.selector
        );
        // the right call with trailing bytes
        _expectCancelRevert(
            _createRawOrder(
                dave,
                100 * ONE,
                _envelope(dave, false, true, address(connector), 0, abi.encodePacked(good, uint8(0))),
                connectorAuthority,
                bytes("")
            ),
            ConnectorCodec.InvalidHook.selector
        );
        // an unknown envelope version
        bytes memory wrongVersion = _envelope(dave, false, true, address(connector), 0, good);
        wrongVersion[0] = 0x02;
        _expectCancelRevert(
            _createRawOrder(dave, 100 * ONE, wrongVersion, connectorAuthority, bytes("")),
            ConnectorCodec.InvalidHook.selector
        );
    }

    /// @dev Words that an ABI decoder would reject cannot be passed off as a
    ///      deadline that is already over.
    function testCancelRefusesAHookWithDirtyArguments() public {
        uint256 pastDeadlineWithDirtyBits = (uint256(1) << 64) | 1;
        bytes memory callData = abi.encodePacked(
            ITronDepositHook.onDeposit.selector,
            bytes32("x"),
            uint256(uint160(dave)),
            pastDeadlineWithDirtyBits
        );
        bytes memory hook = _envelope(dave, false, true, address(connector), 0, callData);
        vm.expectRevert(ConnectorCodec.InvalidHook.selector);
        connector.decodeDepositHook(hook);

        callData = abi.encodePacked(
            ITronDepositHook.onDeposit.selector,
            bytes32("x"),
            (uint256(1) << 160) | uint256(uint160(dave)),
            uint256(1)
        );
        hook = _envelope(dave, false, true, address(connector), 0, callData);
        vm.expectRevert(ConnectorCodec.InvalidHook.selector);
        connector.decodeDepositHook(hook);
    }

    function testCancelRefusesTruncatedHooks() public {
        bytes memory hook = connector.depositHook(HOOK_GAS, bytes32("x"), dave, 1);
        for (uint256 cut = 0; cut < hook.length; cut += 37) {
            bytes memory truncated = new bytes(cut);
            for (uint256 i; i < cut; ++i) truncated[i] = hook[i];
            vm.expectRevert();
            connector.decodeDepositHook(truncated);
        }
    }

    /// @dev The connector can cancel only where DLN recognises it as the
    ///      order authority. An order under somebody else's authority is that
    ///      party's to cancel.
    function testCancelOfAnOrderUnderAnotherAuthorityIsRefusedByDln() public {
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        IDlnDestination.Order memory order = _createRawOrder(
            dave,
            100 * ONE,
            connector.depositHook(HOOK_GAS, bytes32("x"), dave, deadline),
            abi.encodePacked(dave),
            abi.encodePacked(dave)
        );
        vm.warp(deadline + 1);
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        vm.expectRevert(MockDlnDestination.Unauthorized.selector);
        connector.cancelDepositOrder{value: BASE_FEE}(order, 0);

        // its own authority cancels it without the connector
        vm.deal(dave, 1 ether);
        vm.prank(dave);
        baseDlnDestination.sendEvmOrderCancel{value: BASE_FEE}(order, dave, 0);
        _relayDepositCancel(0);
        assertEq(usdt.balanceOf(dave), 100 * ONE);
    }

    function _expectCancelRevert(IDlnDestination.Order memory order, bytes4 selector) internal {
        vm.prank(stranger);
        vm.expectRevert(selector);
        connector.cancelDepositOrder{value: BASE_FEE}(order, 0);
    }

    /*//////////////////////////////////////////////////////////////
                        THE GATEWAY'S ORDER BUILDER
    //////////////////////////////////////////////////////////////*/

    function testDepositOrderChecksItsInputs() public {
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        gateway.depositOrder(100 * ONE, 99 * ONE, deadline, address(0), dave, bytes32(0));
        vm.expectRevert(DeBridgePeer.AddressZero.selector);
        gateway.depositOrder(100 * ONE, 99 * ONE, deadline, dave, address(0), bytes32(0));
        vm.expectRevert(TronGateway.InvalidAmount.selector);
        gateway.depositOrder(0, 99 * ONE, deadline, dave, dave, bytes32(0));
        vm.expectRevert(TronGateway.InvalidAmount.selector);
        gateway.depositOrder(100 * ONE, 0, deadline, dave, dave, bytes32(0));
        vm.expectRevert(TronGateway.InvalidDeadline.selector);
        gateway.depositOrder(100 * ONE, 99 * ONE, uint64(block.timestamp) + 10 minutes - 1, dave, dave, bytes32(0));
        vm.expectRevert(TronGateway.InvalidDeadline.selector);
        gateway.depositOrder(100 * ONE, 99 * ONE, uint64(block.timestamp) + 7 days + 1, dave, dave, bytes32(0));

        // both ends of the range are accepted
        gateway.depositOrder(100 * ONE, 99 * ONE, uint64(block.timestamp) + 10 minutes, dave, dave, bytes32(0));
        gateway.depositOrder(100 * ONE, 99 * ONE, uint64(block.timestamp) + 7 days, dave, dave, bytes32(0));
        assertEq(gateway.orderFee(), TRON_FEE);
    }

    function testHookGasChangeAppliesToNewOrdersOnly() public {
        uint64 deadline = uint64(block.timestamp) + DEPOSIT_TTL;
        (bytes32 firstRef, IDlnDestination.Order memory before) = _tronDeposit(dave, 100 * ONE, 99 * ONE, deadline, dave);
        vm.prank(owner);
        gateway.setDepositHookGas(600_000);
        (bytes32 secondRef, IDlnDestination.Order memory afterChange) = _tronDeposit(dave, 100 * ONE, 99 * ONE, deadline, dave);
        assertEq(before.externalCall, connector.depositHook(HOOK_GAS, firstRef, dave, deadline));
        assertEq(afterChange.externalCall, connector.depositHook(600_000, secondRef, dave, deadline));
        _fillDeposit(before, 99 * ONE);
        _fillDeposit(afterChange, 99 * ONE);
    }

    /*//////////////////////////////////////////////////////////////
                              FINALIZATION
    //////////////////////////////////////////////////////////////*/

    function testFinalizeBatchMintsEveryDeposit() public {
        uint256 count = 16;
        uint256[] memory ids = new uint256[](count);
        address[] memory users = new address[](count);
        for (uint256 i; i < count; ++i) {
            users[i] = makeAddr(string.concat("user", vm.toString(i)));
            uint256 assets = (20 + i) * ONE;
            (, IDlnDestination.Order memory order) = _tronDeposit(users[i], assets, assets, users[i]);
            ids[i] = _fillDeposit(order, assets);
        }
        _cycle();
        uint256 messageIndex = _finalize(ids);
        assertEq(baseGate.messageCount(), messageIndex + 1, "one message for the whole batch");
        _relayToTron(messageIndex);

        uint256 total;
        for (uint256 i; i < count; ++i) {
            uint256 expected = _depositShares(connector.getDeposit(ids[i]).vaultRequestId);
            assertEq(shareToken.balanceOf(users[i]), expected);
            total += expected;
        }
        assertEq(shareToken.totalSupply(), total);
        assertEq(connector.allocatedShares(), total);
        _assertBacked();
    }

    function testFinalizeRejectsBadBatches() public {
        uint256[] memory ids = new uint256[](17);
        for (uint256 i; i < 17; ++i) {
            (, IDlnDestination.Order memory order) = _tronDeposit(dave, 20 * ONE, 20 * ONE, dave);
            ids[i] = _fillDeposit(order, 20 * ONE);
        }
        vm.deal(keeper, 1 ether);

        // not cleared yet: the vault refuses the claim
        uint256[] memory one = new uint256[](1);
        one[0] = 1;
        vm.prank(keeper);
        vm.expectRevert(IEpochVault.RequestNotClaimable.selector);
        connector.finalizeDeposits{value: BASE_FEE}(one);

        _cycle();
        vm.startPrank(keeper);
        vm.expectRevert(EvmTronConnector.InvalidBatch.selector);
        connector.finalizeDeposits{value: BASE_FEE}(ids);
        vm.expectRevert(EvmTronConnector.InvalidBatch.selector);
        connector.finalizeDeposits{value: BASE_FEE}(new uint256[](0));

        uint256[] memory twice = new uint256[](2);
        twice[0] = 1;
        twice[1] = 1;
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.finalizeDeposits{value: BASE_FEE}(twice);

        one[0] = 99;
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.finalizeDeposits{value: BASE_FEE}(one);

        one[0] = 1;
        vm.expectRevert(MockDeBridgeGate.TransferAmountNotCoverFees.selector);
        connector.finalizeDeposits{value: BASE_FEE - 1}(one);

        connector.finalizeDeposits{value: BASE_FEE}(one);
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.finalizeDeposits{value: BASE_FEE}(one);
        vm.stopPrank();
    }

    /// @dev The vault lets anyone claim for a receiver. The connector then
    ///      works the shares out the way the vault did.
    function testFinalizeAfterSomeoneElseClaimedTheVaultRequest() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 1_000 * ONE, 997 * ONE, dave);
        uint256 depositId = _fillDeposit(order, 998 * ONE);
        _cycle();

        vm.prank(stranger);
        uint256 claimed = vault.claim(connector.getDeposit(depositId).vaultRequestId);
        assertEq(vault.balanceOf(address(connector)), claimed);

        _relayToTron(_finalize(depositId));
        assertEq(connector.allocatedShares(), claimed);
        assertEq(shareToken.balanceOf(dave), claimed);
        _assertBacked();
    }

    /// @dev Anything paid above the gate fee is the reward for delivering the
    ///      message on TRON.
    function testFinalizeForwardsTheExecutionReward() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 100 * ONE, 99 * ONE, dave);
        uint256 depositId = _fillDeposit(order, 99 * ONE);
        _cycle();
        uint256[] memory ids = new uint256[](1);
        ids[0] = depositId;
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        connector.finalizeDeposits{value: BASE_FEE + 0.002 ether}(ids);
        assertEq(baseGate.getMessage(0).executionFee, 0.002 ether);
        assertEq(address(connector).balance, 0);
    }

    function testAcknowledgementsMayArriveInAnyOrder() public {
        (, IDlnDestination.Order memory orderA) = _tronDeposit(dave, 100 * ONE, 99 * ONE, dave);
        (, IDlnDestination.Order memory orderB) = _tronDeposit(erin, 200 * ONE, 199 * ONE, erin);
        uint256 first = _fillDeposit(orderA, 99 * ONE);
        uint256 second = _fillDeposit(orderB, 199 * ONE);
        _cycle();
        uint256 messageA = _finalize(first);
        uint256 messageB = _finalize(second);

        _relayToTron(messageB);
        assertEq(shareToken.balanceOf(dave), 0);
        assertGt(shareToken.balanceOf(erin), 0);
        _assertBacked();
        _relayToTron(messageA);
        assertEq(shareToken.totalSupply(), connector.allocatedShares());
    }

    function testDepositQueuedBeforeAPauseIsStillFinalized() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(erin, 200 * ONE, 199 * ONE, erin);
        uint256 depositId = _fillDeposit(order, 199 * ONE);
        vm.prank(owner);
        connector.pause();
        _cycle();
        _relayToTron(_finalize(depositId));
        assertGt(shareToken.balanceOf(erin), 0);
        _assertBacked();
    }

    /*//////////////////////////////////////////////////////////////
                    DEPOSIT STUCK IN AN UNCLEARED EPOCH
    //////////////////////////////////////////////////////////////*/

    function _stuckDeposit() internal returns (uint256 depositId, uint256 payoutId) {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 1_000 * ONE, 997 * ONE, dave);
        depositId = _fillDeposit(order, 998 * ONE);

        // While the epoch is open the deposit is simply waiting.
        vm.expectRevert(EvmTronConnector.NotStuck.selector);
        connector.cancelStuckDeposit(depositId);

        // The epoch closes and the accountant is frozen: nothing can clear.
        _advance(1 hours);
        _tick();
        _advance(1);
        vault.closeEpoch();
        vm.prank(guardian);
        accountant.freeze();
        vm.expectRevert(IEpochVault.TickNotUsable.selector);
        vault.clearDeposits();

        _advance(STUCK_DELAY - 2);
        vm.expectRevert(EvmTronConnector.NotStuck.selector);
        connector.cancelStuckDeposit(depositId);

        _advance(2);
        vm.prank(stranger);
        payoutId = connector.cancelStuckDeposit(depositId);
    }

    function testStuckDepositBecomesAPayoutOwedToTheReceiver() public {
        (uint256 depositId, uint256 payoutId) = _stuckDeposit();
        assertEq(payoutId, connector.REFUND_PAYOUT_FLAG() | depositId);

        EvmTronConnector.Payout memory payout = connector.getPayout(payoutId);
        assertEq(uint8(payout.state), uint8(EvmTronConnector.PayoutState.Ready));
        assertEq(payout.controller, dave);
        assertEq(payout.receiver, dave);
        assertEq(payout.assets, 998 * ONE);
        assertEq(payout.minAssetsOut, connector.UNSET_MIN_ASSETS());
        assertEq(uint8(connector.getDeposit(depositId).state), uint8(EvmTronConnector.DepositState.Cancelled));
        assertEq(connector.pendingDepositAssets(), 0);
        assertEq(connector.pendingPayoutAssets(), 998 * ONE);
        assertEq(usdc.balanceOf(address(connector)), 998 * ONE);
        _assertBacked();

        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.cancelStuckDeposit(depositId);
        uint256[] memory ids = new uint256[](1);
        ids[0] = depositId;
        vm.deal(keeper, 1 ether);
        vm.prank(keeper);
        vm.expectRevert(EvmTronConnector.InvalidState.selector);
        connector.finalizeDeposits{value: BASE_FEE}(ids);

        // Nobody chose a price for the way back yet, so nobody can bridge it.
        vm.prank(keeper);
        vm.expectRevert(EvmTronConnector.MinimumNotSet.selector);
        connector.settlePayout{value: BASE_FEE}(payoutId, 1);
        _advance(KEEPER_WINDOW);
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        vm.expectRevert(EvmTronConnector.MinimumNotSet.selector);
        connector.settlePayout{value: BASE_FEE}(payoutId, 1);

        // The receiver sets the minimum from TRON and the money comes back.
        _relayToBase(_tronUpdatePayout(dave, payoutId, false, dave, 985 * ONE));
        IDlnDestination.Order memory order = _settle(keeper, payoutId, 990 * ONE);
        _fillPayout(order, 990 * ONE);
        assertEq(usdt.balanceOf(dave), 990 * ONE);
        assertEq(connector.pendingPayoutAssets(), 0);
        _assertBacked();
    }

    function testStuckDepositCanBeTakenOnBaseInstead() public {
        (, uint256 payoutId) = _stuckDeposit();
        _relayToBase(_tronUpdatePayout(dave, payoutId, true, erin, 0));

        vm.prank(stranger);
        connector.settlePayout(payoutId, 0);
        assertEq(usdc.balanceOf(erin), 998 * ONE);
        assertEq(uint8(connector.getPayout(payoutId).state), uint8(EvmTronConnector.PayoutState.Paid));
        assertEq(connector.pendingPayoutAssets(), 0);
    }

    function testClearedDepositIsNotStuck() public {
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, 1_000 * ONE, 997 * ONE, dave);
        uint256 depositId = _fillDeposit(order, 998 * ONE);
        _cycle();
        _advance(STUCK_DELAY);
        vm.expectRevert(EvmTronConnector.NotStuck.selector);
        connector.cancelStuckDeposit(depositId);
        _relayToTron(_finalize(depositId));
        assertGt(shareToken.balanceOf(dave), 0);
    }

    /*//////////////////////////////////////////////////////////////
                                  FUZZ
    //////////////////////////////////////////////////////////////*/

    function testFuzzDepositMintsExactlyTheVaultShares(uint256 assets, uint256 deliveredBps, uint256 extra) public {
        assets = bound(assets, 10 * ONE, 100_000 * ONE);
        deliveredBps = bound(deliveredBps, 5_000, 10_000);
        extra = bound(extra, 0, 5 * ONE);
        uint256 minBase = (assets * deliveredBps) / 10_000;
        uint256 delivered = minBase + extra;

        (, IDlnDestination.Order memory order) = _tronDeposit(dave, assets, minBase, dave);
        uint256 depositId = _fillDeposit(order, delivered);
        _cycle();
        uint256 expected = _depositShares(connector.getDeposit(depositId).vaultRequestId);
        _relayToTron(_finalize(depositId));

        assertEq(shareToken.balanceOf(dave), expected);
        assertEq(connector.allocatedShares(), expected);
        assertEq(vault.balanceOf(address(connector)), expected);
        assertEq(usdc.balanceOf(address(connector)), 0);
        _assertBacked();
    }

    function testFuzzCancelledDepositRefundsInFull(uint256 assets, uint256 ttl) public {
        assets = bound(assets, 10 * ONE, 100_000 * ONE);
        ttl = bound(ttl, 10 minutes, 7 days);
        uint64 deadline = uint64(block.timestamp + ttl);
        (, IDlnDestination.Order memory order) = _tronDeposit(dave, assets, assets, deadline, dave);

        vm.warp(uint256(deadline) + 1);
        uint256 nativeBefore = dave.balance;
        _relayDepositCancel(_cancelDeposit(order));

        assertEq(usdt.balanceOf(dave), assets);
        assertEq(dave.balance, nativeBefore + TRON_FEE);
        assertEq(usdt.balanceOf(address(tronDlnSource)), 0);
    }

    function testFuzzHookRoundTrip(uint32 txGas, bytes32 ref, address receiver, uint64 deadline) public view {
        bytes memory hook = connector.depositHook(txGas, ref, receiver, deadline);
        (bytes32 readRef, address readReceiver, uint64 readDeadline) = connector.decodeDepositHook(hook);
        assertEq(readRef, ref);
        assertEq(readReceiver, receiver);
        assertEq(readDeadline, deadline);
    }
}
