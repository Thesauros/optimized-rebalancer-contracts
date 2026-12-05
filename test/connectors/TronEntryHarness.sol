// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {TickFixture} from "../tick/TickFixture.sol";
import {IEpochVault} from "../../contracts/tick/interfaces/IEpochVault.sol";
import {TronGateway} from "../../contracts/connectors/TronGateway.sol";
import {TronTUSDT} from "../../contracts/connectors/TronTUSDT.sol";
import {EvmTronConnector} from "../../contracts/connectors/EvmTronConnector.sol";
import {IDlnDestination} from "../../contracts/connectors/interfaces/IDlnDestination.sol";
import {IDlnSource} from "../../contracts/connectors/interfaces/IDlnSource.sol";
import {
    DlnOrderCodec,
    MockDeBridgeGate,
    MockDlnDestination,
    MockDlnSource,
    MockExternalCallAdapter,
    TronUsdtMock
} from "./mocks/MockDeBridge.sol";

/**
 * @title TronEntryHarness
 * @notice TRON and Base in one EVM. The Base side is the real cross-chain
 *         stack from `TickFixture` (EpochVault, TickAccountant, agents); the
 *         TRON side is the gateway over a USDT that behaves like TRON's. The
 *         two are joined by test doubles of deBridge, and nothing crosses
 *         between them unless a test relays it, which is what makes ordering,
 *         delay and loss of a message testable.
 * @dev Amounts of the two native coins share one balance here. They are kept
 *      apart by size: TRON fees are in sun (4 TRX = 4e6), Base fees in wei.
 */
abstract contract TronEntryHarness is TickFixture {
    uint256 internal constant TRON = 100000026;
    uint256 internal constant BASE = 8453;
    uint88 internal constant TRON_FEE = 4_000_000;
    uint88 internal constant BASE_FEE = 0.001 ether;

    uint64 internal constant KEEPER_WINDOW = 1 hours;
    uint64 internal constant STUCK_DELAY = 7 days;
    uint64 internal constant DEPOSIT_TTL = 1 hours;

    uint32 internal constant HOOK_GAS = 1_000_000;
    uint256 internal constant CONNECTOR_MIN_DEPOSIT = 5 * ONE;
    uint256 internal constant CONNECTOR_CAP = 1_000_000 * ONE;

    address internal owner = makeAddr("entryOwner");
    address internal keeper = makeAddr("keeper");
    address internal taker = makeAddr("taker");
    address internal stranger = makeAddr("stranger");
    address internal dave = makeAddr("dave");
    address internal erin = makeAddr("erin");

    TronUsdtMock internal usdt;
    MockDeBridgeGate internal tronGate;
    MockDlnSource internal tronDlnSource;
    MockDlnDestination internal tronDlnDestination;
    MockDeBridgeGate internal baseGate;
    MockDlnSource internal baseDlnSource;
    MockDlnDestination internal baseDlnDestination;

    TronGateway internal gateway;
    TronTUSDT internal shareToken;
    EvmTronConnector internal connector;

    /// @dev Source of the references tests attach to their deposits.
    uint256 internal refCounter;

    function setUp() public virtual override {
        super.setUp();

        usdt = new TronUsdtMock();
        tronGate = new MockDeBridgeGate(TRON, TRON_FEE, BASE);
        tronDlnSource = new MockDlnSource(TRON, TRON_FEE, BASE, true);
        tronDlnDestination = new MockDlnDestination(TRON, TRON_FEE, true);
        baseGate = new MockDeBridgeGate(BASE, BASE_FEE, TRON);
        baseDlnSource = new MockDlnSource(BASE, BASE_FEE, TRON, false);
        baseDlnDestination = new MockDlnDestination(BASE, BASE_FEE, false);

        gateway = new TronGateway(
            owner,
            address(usdt),
            address(usdc),
            address(tronGate),
            address(tronDlnSource),
            address(tronDlnDestination),
            BASE,
            keeper,
            "Thesauros Cross-Chain USDC (TRON)",
            "tUSDT"
        );
        shareToken = gateway.shareToken();
        connector = new EvmTronConnector(
            owner,
            address(vault),
            address(usdt),
            address(baseGate),
            address(baseDlnSource),
            address(baseDlnDestination),
            TRON,
            0,
            keeper,
            KEEPER_WINDOW,
            STUCK_DELAY
        );

        vm.startPrank(owner);
        gateway.setPeer(address(connector));
        connector.setPeer(address(gateway));
        connector.setDepositLimits(CONNECTOR_MIN_DEPOSIT, CONNECTOR_CAP);
        vm.stopPrank();
    }

    /*//////////////////////////////////////////////////////////////
                              TRON ACTIONS
    //////////////////////////////////////////////////////////////*/

    /// @dev `user` deposits the way a wallet does: approve DlnSource, then
    ///      create the order the gateway built. Nothing touches the gateway.
    function _tronDeposit(
        address user,
        uint256 assets,
        uint256 minBaseAssets,
        address receiver
    ) internal returns (bytes32 ref, IDlnDestination.Order memory order) {
        return _tronDeposit(user, assets, minBaseAssets, uint64(block.timestamp) + DEPOSIT_TTL, receiver);
    }

    function _tronDeposit(
        address user,
        uint256 assets,
        uint256 minBaseAssets,
        uint64 deadline,
        address receiver
    ) internal returns (bytes32 ref, IDlnDestination.Order memory order) {
        ref = bytes32(++refCounter);
        IDlnSource.OrderCreation memory creation = gateway.depositOrder(
            assets,
            minBaseAssets,
            deadline,
            receiver,
            user,
            ref
        );
        order = tronDlnSource.getOrder(_createOrderOnTron(user, creation));
    }

    function _createOrderOnTron(
        address user,
        IDlnSource.OrderCreation memory creation
    ) internal returns (bytes32 orderId) {
        usdt.mint(user, creation.giveAmount);
        vm.deal(user, user.balance + TRON_FEE);
        vm.startPrank(user, user);
        usdt.approve(address(tronDlnSource), creation.giveAmount);
        orderId = tronDlnSource.createOrder{value: TRON_FEE}(creation, bytes(""), 0, bytes(""));
        vm.stopPrank();
    }

    function _tronRedeem(
        address user,
        uint256 shares,
        uint256 minAssetsOut,
        address receiver
    ) internal returns (uint256 redeemId, uint256 messageIndex) {
        messageIndex = tronGate.messageCount();
        vm.deal(user, user.balance + TRON_FEE);
        vm.prank(user, user);
        redeemId = gateway.requestRedeem{value: TRON_FEE}(shares, minAssetsOut, receiver);
    }

    function _tronUpdatePayout(
        address user,
        uint256 payoutId,
        bool toBase,
        address receiver,
        uint256 minAssetsOut
    ) internal returns (uint256 messageIndex) {
        messageIndex = tronGate.messageCount();
        vm.deal(user, user.balance + TRON_FEE);
        vm.prank(user, user);
        gateway.updatePayout{value: TRON_FEE}(payoutId, toBase, receiver, minAssetsOut);
    }

    /*//////////////////////////////////////////////////////////////
                              BASE ACTIONS
    //////////////////////////////////////////////////////////////*/

    /// @dev A taker fulfils a deposit order on Base, which runs the hook.
    ///      Returns the id the connector gave the deposit.
    function _fillDeposit(
        IDlnDestination.Order memory order,
        uint256 amount
    ) internal returns (uint256 depositId) {
        usdc.mint(taker, amount);
        vm.startPrank(taker, taker);
        usdc.approve(address(baseDlnDestination), amount);
        baseDlnDestination.fulfillOrder(order, amount, DlnOrderCodec.orderId(order), "", taker, taker);
        vm.stopPrank();
        depositId = connector.depositCount();
    }

    /// @dev Anyone cancels an unfilled deposit order once its deadline passed.
    function _cancelDeposit(IDlnDestination.Order memory order) internal returns (uint256 cancelIndex) {
        cancelIndex = baseDlnDestination.cancelCount();
        vm.deal(stranger, stranger.balance + BASE_FEE);
        vm.prank(stranger);
        connector.cancelDepositOrder{value: BASE_FEE}(order, 0);
    }

    /// @dev A fill that must fail, and must leave the order open.
    function _fillDepositExpectRevert(
        IDlnDestination.Order memory order,
        uint256 amount,
        bytes memory revertData
    ) internal {
        bytes32 orderId = DlnOrderCodec.orderId(order);
        uint256 balanceBefore = usdc.balanceOf(taker);
        usdc.mint(taker, amount);
        vm.startPrank(taker, taker);
        usdc.approve(address(baseDlnDestination), amount);
        vm.expectRevert(revertData);
        baseDlnDestination.fulfillOrder(order, amount, orderId, "", taker, taker);
        vm.stopPrank();
        assertEq(usdc.balanceOf(taker), balanceBefore + amount, "taker lost money on a failed fill");
        assertEq(baseDlnDestination.takeStatus(orderId), 0, "failed fill changed the order");
    }

    /// @dev What a fulfilment reverts with when the hook reverts with `inner`.
    function _hookFailure(
        IDlnDestination.Order memory order,
        bytes memory inner
    ) internal view returns (bytes memory) {
        return
            abi.encodeWithSelector(
                MockExternalCallAdapter.FailedExecuteExternalCall.selector,
                DlnOrderCodec.orderId(order),
                address(baseDlnDestination.externalCallAdapter().defaultExecutor()),
                inner
            );
    }

    function _finalize(uint256 depositId) internal returns (uint256 messageIndex) {
        uint256[] memory ids = new uint256[](1);
        ids[0] = depositId;
        return _finalize(ids);
    }

    function _finalize(uint256[] memory ids) internal returns (uint256 messageIndex) {
        messageIndex = baseGate.messageCount();
        vm.deal(keeper, keeper.balance + BASE_FEE);
        vm.prank(keeper);
        connector.finalizeDeposits{value: BASE_FEE}(ids);
    }

    function _settle(
        address caller,
        uint256 payoutId,
        uint256 takeAmount
    ) internal returns (IDlnDestination.Order memory order) {
        vm.deal(caller, caller.balance + BASE_FEE);
        vm.prank(caller, caller);
        bytes32 orderId = connector.settlePayout{value: BASE_FEE}(payoutId, takeAmount);
        order = baseDlnSource.getOrder(orderId);
    }

    /// @dev A taker fulfils a payout order on TRON: USDT goes straight to the payee.
    function _fillPayout(IDlnDestination.Order memory order, uint256 amount) internal {
        usdt.mint(taker, amount);
        vm.startPrank(taker, taker);
        usdt.approve(address(tronDlnDestination), amount);
        tronDlnDestination.fulfillOrder(order, amount, DlnOrderCodec.orderId(order), "", taker);
        vm.stopPrank();
    }

    /*//////////////////////////////////////////////////////////////
                                 RELAYS
    //////////////////////////////////////////////////////////////*/

    /// @dev Delivers message `index` sent on Base to its target on TRON, the
    ///      way the TRON gate does once the validators signed it.
    function _relayToTron(uint256 index) internal {
        MockDeBridgeGate.Message memory message = baseGate.getMessage(index);
        assertEq(message.dstChainId, TRON, "message is not for TRON");
        tronGate.deliver(BASE, abi.encodePacked(message.sender), _toAddress(message.target), message.data);
    }

    function _relayToBase(uint256 index) internal {
        MockDeBridgeGate.Message memory message = tronGate.getMessage(index);
        assertEq(message.dstChainId, BASE, "message is not for Base");
        baseGate.deliver(TRON, abi.encodePacked(message.sender), _toAddress(message.target), message.data);
    }

    /// @dev Executes on TRON the cancel that Base's DlnDestination sent for a
    ///      deposit order: DlnSource refunds the beneficiary directly.
    function _relayDepositCancel(uint256 index) internal returns (bool executed) {
        MockDlnDestination.PendingCancel memory pending = baseDlnDestination.getCancel(index);
        assertEq(pending.giveChainId, TRON, "cancel is not for TRON");
        return tronDlnSource.mockClaimCancel(pending.orderId, pending.beneficiary);
    }

    /// @dev Executes on Base the cancel that TRON's DlnDestination sent for a
    ///      payout order.
    function _relayPayoutCancel(uint256 index) internal returns (bool executed) {
        MockDlnDestination.PendingCancel memory pending = tronDlnDestination.getCancel(index);
        assertEq(pending.giveChainId, BASE, "cancel is not for Base");
        return baseDlnSource.mockClaimCancel(pending.orderId, pending.beneficiary);
    }

    /*//////////////////////////////////////////////////////////////
                               FULL FLOWS
    //////////////////////////////////////////////////////////////*/

    /// @dev `user` deposits `assets` USDT on TRON, a taker delivers
    ///      `baseAssets` on Base, the epoch clears and the mirror is minted.
    function _depositAndMint(
        address user,
        uint256 assets,
        uint256 baseAssets
    ) internal returns (uint256 depositId, uint256 shares) {
        (, IDlnDestination.Order memory order) = _tronDeposit(user, assets, baseAssets, user);
        depositId = _fillDeposit(order, baseAssets);
        _cycle();
        uint256 balanceBefore = shareToken.balanceOf(user);
        _relayToTron(_finalize(depositId));
        shares = shareToken.balanceOf(user) - balanceBefore;
    }

    /// @dev `user` burns `shares`, the redemption clears and is collected.
    function _redeemToReady(
        address user,
        uint256 shares,
        uint256 minAssetsOut,
        address receiver
    ) internal returns (uint256 payoutId, uint256 assets) {
        uint256 messageIndex;
        (payoutId, messageIndex) = _tronRedeem(user, shares, minAssetsOut, receiver);
        _relayToBase(messageIndex);
        _cycle();
        connector.claimPayout(payoutId);
        assets = connector.getPayout(payoutId).assets;
    }

    /*//////////////////////////////////////////////////////////////
                               ASSERTIONS
    //////////////////////////////////////////////////////////////*/

    /// @dev What must hold after every step, whatever was or was not relayed.
    function _assertBacked() internal view {
        assertLe(shareToken.totalSupply(), connector.allocatedShares(), "mirror exceeds backing");
        assertGe(
            vault.balanceOf(address(connector)),
            connector.allocatedShares() + connector.queuedRedeemShares(),
            "backing shares missing"
        );
        assertGe(usdc.balanceOf(address(connector)), connector.pendingPayoutAssets(), "payout assets missing");
        assertGe(address(connector).balance, connector.nativeOwedTotal(), "owed native missing");
    }

    function _depositShares(uint256 vaultRequestId) internal view returns (uint256) {
        IEpochVault.Request memory request = vault.getRequest(vaultRequestId);
        return (uint256(request.amount) * WAD) / vault.getEpoch(request.epoch).rateOffer;
    }

    function _toAddress(bytes memory value) internal pure returns (address) {
        return DlnOrderCodec.toAddress(value);
    }
}
