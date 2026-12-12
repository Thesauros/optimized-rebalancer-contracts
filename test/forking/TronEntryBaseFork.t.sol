// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Vm} from "forge-std/Vm.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {TickFixture} from "../tick/TickFixture.sol";
import {FeeCapAsset} from "../unit/PerformanceFeeCap.t.sol";
import {IEpochVault} from "../../contracts/tick/interfaces/IEpochVault.sol";
import {EvmTronConnector} from "../../contracts/connectors/EvmTronConnector.sol";
import {IPeerMessageReceiver} from "../../contracts/connectors/base/DeBridgePeer.sol";
import {IDeBridgeGate} from "../../contracts/connectors/interfaces/IDeBridgeGate.sol";
import {IDlnDestination} from "../../contracts/connectors/interfaces/IDlnDestination.sol";
import {IDlnSource} from "../../contracts/connectors/interfaces/IDlnSource.sol";
import {ConnectorCodec} from "../../contracts/connectors/libraries/ConnectorCodec.sol";
import {DlnOrderCodec} from "../connectors/mocks/MockDeBridge.sol";
import {ForkPins} from "./ForkPins.sol";

interface ILiveDlnDestination {
    function fulfillOrder(
        IDlnDestination.Order memory order,
        uint256 fulFillAmount,
        bytes32 orderId,
        bytes calldata permitEnvelope,
        address unlockAuthority,
        address externalCallRewardBeneficiary
    ) external payable;

    function fulfillOrder(
        IDlnDestination.Order memory order,
        uint256 fulFillAmount,
        bytes32 orderId,
        bytes calldata permitEnvelope,
        address unlockAuthority
    ) external payable;

    function getOrderId(IDlnDestination.Order memory order) external pure returns (bytes32);

    function takeOrders(
        bytes32 orderId
    ) external view returns (uint8 status, address takerAddress, uint32 giveChainId, uint256 bigGiveChainId);

    function chainEngines(uint256 chainId) external view returns (uint8);

    function dlnSourceAddresses(uint256 chainId) external view returns (bytes memory);

    function externalCallAdapter() external view returns (address);
}

interface ILiveDlnSource {
    function claimCancel(bytes32 orderId, address beneficiary) external;

    function chainEngines(uint256 chainId) external view returns (uint8);

    function dlnDestinationAddresses(uint256 chainId) external view returns (bytes memory);

    function masterNonce(address maker) external view returns (uint256);
}

interface ILiveExternalCallAdapter {
    function defaultExecutor() external view returns (address);
}

interface ILiveCallProxy {
    function callERC20(
        address token,
        address reserveAddress,
        address receiver,
        bytes memory data,
        uint256 flags,
        bytes memory nativeSender,
        uint256 chainIdFrom
    ) external returns (bool);
}

interface IFiatToken {
    function masterMinter() external view returns (address);

    function configureMinter(address minter, uint256 minterAllowedAmount) external returns (bool);
}

/**
 * @notice The connector against the live deBridge contracts on Base and live
 *         USDC: DlnDestination with its external call adapter and executor,
 *         DlnSource, the gate and its call proxy. The vault is the real
 *         cross-chain stack from `TickFixture`, deployed on the fork over
 *         USDC, because a live vault's epochs cannot be driven from a test.
 *
 *         What is real: every deBridge call the connector makes or receives on
 *         Base, and the token. What is simulated: the TRON side, and the
 *         validators' signatures; an inbound message is executed by calling
 *         the live call proxy as the gate, which is exactly what the gate does
 *         once it has checked the signatures.
 *
 *         The unit suites run on test doubles of deBridge. This suite is what
 *         says the doubles tell the truth where the connector depends on them:
 *         order ids, the hook envelope, fee handling, the cancel and refund
 *         paths, message origin.
 */
contract TronEntryBaseForkTest is TickFixture {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant GATE = 0xc1656B63D9EEBa6d114f6bE19565177893e5bCBF;
    address internal constant DLN_SOURCE = 0xeF4fB24aD0916217251F553c0596F8Edc630EB66;
    address internal constant DLN_DESTINATION = 0xE7351Fd770A37282b91D153Ee690B63579D6dd7f;

    /// @dev TRON USDT in its 20-byte form, as deBridge addresses it.
    address internal constant TRON_USDT = 0xa614f803B6FD780986A42c78Ec9c7f77e6DeD13C;

    uint256 internal constant TRON = 100000026;
    uint256 internal constant BASE = 8453;
    uint8 internal constant ENGINE_EVM = 1;

    uint8 internal constant TAKE_NOT_SET = 0;
    uint8 internal constant TAKE_FULFILLED = 1;
    uint8 internal constant TAKE_SENT_CANCEL = 3;
    uint8 internal constant GIVE_CREATED = 1;
    uint8 internal constant GIVE_CLAIMED_CANCEL = 3;

    /// @dev REVERT_IF_EXTERNAL_FAIL | PROXY_WITH_SENDER, the flags of every
    ///      message `sendMessage` sends.
    uint256 internal constant MESSAGE_FLAGS = (1 << 1) | (1 << 2);

    uint32 internal constant HOOK_GAS = 1_000_000;
    uint64 internal constant KEEPER_WINDOW = 1 hours;
    uint64 internal constant STUCK_DELAY = 7 days;

    bytes32 internal constant CREATED_ORDER_TOPIC =
        keccak256(
            "CreatedOrder((uint64,bytes,uint256,bytes,uint256,uint256,bytes,uint256,bytes,bytes,bytes,bytes,bytes,bytes),bytes32,bytes,uint256,uint256,uint32,bytes)"
        );

    address internal owner = makeAddr("entryOwner");
    address internal keeper = makeAddr("keeper");
    address internal taker = makeAddr("taker");
    address internal stranger = makeAddr("stranger");
    address internal dave = makeAddr("dave");
    address internal erin = makeAddr("erin");
    /// @dev The gateway's TRON address in 20-byte form. Nothing runs there.
    address internal gateway = makeAddr("tronGateway");

    ILiveDlnDestination internal constant destination = ILiveDlnDestination(DLN_DESTINATION);
    ILiveDlnSource internal constant source = ILiveDlnSource(DLN_SOURCE);

    EvmTronConnector internal connector;
    address internal executor_;
    address internal adapter;
    bool internal forked;
    uint64 internal orderNonce;

    function setUp() public override {
        string memory url = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(url).length == 0) return;
        ForkPins.selectFork(vm, url, ForkPins.BASE_VAR, ForkPins.BASE);
        forked = true;
        super.setUp();

        connector = new EvmTronConnector(
            owner,
            address(vault),
            TRON_USDT,
            GATE,
            DLN_SOURCE,
            DLN_DESTINATION,
            TRON,
            0,
            keeper,
            KEEPER_WINDOW,
            STUCK_DELAY
        );
        vm.startPrank(owner);
        connector.setPeer(gateway);
        connector.setDepositLimits(5 * ONE, 1_000_000 * ONE);
        vm.stopPrank();

        adapter = destination.externalCallAdapter();
        executor_ = ILiveExternalCallAdapter(adapter).defaultExecutor();

        // Everything a fulfilment needs is in place before a test starts, so
        // a test can make the fulfilment its first call and measure it cold.
        usdc.mint(taker, 1_000_000 * ONE);
        vm.prank(taker);
        usdc.approve(DLN_DESTINATION, type(uint256).max);
        usdc.mint(stranger, 1_000 * ONE);
        vm.prank(stranger);
        usdc.approve(address(connector), 998 * ONE);
        vm.deal(keeper, 10 ether);
        vm.deal(stranger, 10 ether);
    }

    /// @dev The stack stays at the forked block and its time. The fixture's
    ///      own start, block 1,000, cannot be used on a fork: when a test
    ///      moves a block forward forge looks up the hash of the block it
    ///      leaves, and for a block below the fork's it finds that hash by
    ///      walking back from the fork block one request at a time.
    function _startClock() internal view override {
        assertEq(block.chainid, HUB, "the fork is not Base");
    }

    /// @dev The stack is built on live USDC; this contract is made one of its
    ///      minters so the fixture can fund actors the way it does everywhere.
    function _newAsset() internal override returns (FeeCapAsset) {
        IFiatToken token = IFiatToken(USDC);
        vm.prank(token.masterMinter());
        token.configureMinter(address(this), type(uint256).max);
        return FeeCapAsset(USDC);
    }

    /*//////////////////////////////////////////////////////////////
                         WHAT THE DESIGN RELIES ON
    //////////////////////////////////////////////////////////////*/

    function testLiveDeBridgeSupportsThePair() public {
        if (!forked) return;
        IDeBridgeGate gate = IDeBridgeGate(GATE);
        (uint256 chainFee, bool supported, ) = gate.getChainToConfig(TRON);
        assertTrue(supported, "the gate does not send to TRON");
        assertGt(gate.callProxy().code.length, 0, "no call proxy");

        // TRON is an EVM-engine chain for DLN: 20-byte addresses, and orders
        // from it are cancelled with `sendEvmOrderCancel`.
        assertEq(source.chainEngines(TRON), ENGINE_EVM, "DlnSource: TRON is not an EVM-engine chain");
        assertEq(destination.chainEngines(TRON), ENGINE_EVM, "DlnDestination: TRON is not an EVM-engine chain");
        assertEq(source.dlnDestinationAddresses(TRON).length, 20, "no DlnDestination on TRON");
        assertEq(destination.dlnSourceAddresses(TRON).length, 20, "no DlnSource on TRON");
        assertGt(adapter.code.length, 0, "no external call adapter");
        assertGt(executor_.code.length, 0, "no default executor");

        assertEq(connector.orderFee(), IDlnSource(DLN_SOURCE).globalFixedNativeFee());
        assertEq(connector.messageFee(), chainFee != 0 ? chainFee : gate.globalFixedNativeFee());
        assertGt(connector.messageFee(), 0);
        assertEq(address(connector.asset()), USDC);

        emit log_named_uint("DLN order fee on Base, wei", connector.orderFee());
        emit log_named_uint("gate message fee Base -> TRON, wei", connector.messageFee());
        emit log_named_bytes("DlnSource on TRON", destination.dlnSourceAddresses(TRON));
        emit log_named_bytes("DlnDestination on TRON", source.dlnDestinationAddresses(TRON));
    }

    /*//////////////////////////////////////////////////////////////
                                 DEPOSIT
    //////////////////////////////////////////////////////////////*/

    function testDepositThroughTheLiveDlnStack() public {
        if (!forked) return;
        uint64 deadline = uint64(block.timestamp) + 1 hours;
        IDlnDestination.Order memory order = _depositOrder(dave, 1_000 * ONE, 997 * ONE, HOOK_GAS, deadline);
        bytes32 orderId = destination.getOrderId(order);
        assertEq(DlnOrderCodec.orderId(order), orderId, "the test double computes another order id");

        uint256 takerBefore = usdc.balanceOf(taker);
        _fill(order, 998 * ONE);

        // The live executor approved the connector for what the taker
        // delivered, the hook took all of it, and nothing is left on the way.
        assertEq(connector.depositCount(), 1);
        EvmTronConnector.DepositRecord memory record = connector.getDeposit(1);
        assertEq(uint8(record.state), uint8(EvmTronConnector.DepositState.Queued));
        assertEq(record.receiver, dave);
        assertEq(record.assets, 998 * ONE);
        assertEq(record.ref, bytes32("deposit"));
        assertEq(takerBefore - usdc.balanceOf(taker), 998 * ONE);
        assertEq(usdc.balanceOf(address(connector)), 0);
        assertEq(usdc.balanceOf(adapter), 0);
        assertEq(usdc.balanceOf(executor_), 0);
        assertEq(usdc.allowance(executor_, address(connector)), 0);
        assertEq(usdc.balanceOf(dave), 0, "the fallback address received something");
        assertEq(_takeStatus(orderId), TAKE_FULFILLED);
        assertEq(vault.getRequest(record.vaultRequestId).amount, 998 * ONE);

        // The epoch clears and the acknowledgement leaves through the live gate.
        _cycle();
        uint256[] memory ids = new uint256[](1);
        ids[0] = 1;
        uint256 fee = connector.messageFee();
        vm.prank(keeper);
        vm.expectRevert(bytes4(keccak256("TransferAmountNotCoverFees()")));
        connector.finalizeDeposits{value: fee - 1}(ids);

        vm.recordLogs();
        vm.prank(keeper);
        bytes32 submissionId = connector.finalizeDeposits{value: fee}(ids);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertTrue(submissionId != bytes32(0));

        uint256 shares = connector.allocatedShares();
        assertGt(shares, 0);
        assertEq(vault.balanceOf(address(connector)), shares);
        ConnectorCodec.DepositAck[] memory acks = new ConnectorCodec.DepositAck[](1);
        acks[0] = ConnectorCodec.DepositAck({ref: bytes32("deposit"), receiver: dave, shares: shares});
        assertTrue(
            _emittedBy(
                logs,
                GATE,
                abi.encodeCall(IPeerMessageReceiver.receiveMessage, (ConnectorCodec.encodeDepositAcks(acks)))
            ),
            "the gate did not send the acknowledgement"
        );
        assertEq(address(connector).balance, 0, "the message fee stayed in the connector");
    }

    /// @dev The live adapter refuses to park a hooked fulfilment: the order's
    ///      envelope forbids delayed execution.
    function testLiveAdapterRefusesAFulfilmentThatSkipsTheHook() public {
        if (!forked) return;
        IDlnDestination.Order memory order = _depositOrder(
            dave,
            1_000 * ONE,
            997 * ONE,
            HOOK_GAS,
            uint64(block.timestamp) + 1 hours
        );
        bytes32 orderId = destination.getOrderId(order);
        vm.prank(taker, taker);
        vm.expectRevert(bytes4(keccak256("DisabledDelayedExecution()")));
        destination.fulfillOrder(order, 998 * ONE, orderId, "", taker);
        assertEq(_takeStatus(orderId), TAKE_NOT_SET);
    }

    /// @dev A hook that reverts takes the whole fulfilment with it, and the
    ///      order stays open for a later fill.
    function testRefusedHookRevertsTheLiveFulfilment() public {
        if (!forked) return;
        IDlnDestination.Order memory order = _depositOrder(
            dave,
            1_000 * ONE,
            997 * ONE,
            HOOK_GAS,
            uint64(block.timestamp) + 1 hours
        );
        bytes32 orderId = destination.getOrderId(order);
        vm.prank(owner);
        connector.pause();

        uint256 takerBefore = usdc.balanceOf(taker);
        vm.prank(taker, taker);
        vm.expectRevert(
            abi.encodeWithSignature(
                "FailedExecuteExternalCall(bytes32,address,bytes)",
                orderId,
                executor_,
                abi.encodeWithSelector(Pausable.EnforcedPause.selector)
            )
        );
        destination.fulfillOrder(order, 998 * ONE, orderId, "", taker, taker);
        assertEq(usdc.balanceOf(taker), takerBefore);
        assertEq(_takeStatus(orderId), TAKE_NOT_SET);

        vm.prank(owner);
        connector.unpause();
        _fill(order, 998 * ONE);
        assertEq(connector.getDeposit(1).assets, 998 * ONE);
    }

    /*//////////////////////////////////////////////////////////////
                        DEPOSIT ORDER NOBODY FILLED
    //////////////////////////////////////////////////////////////*/

    function testUnfilledDepositIsCancelledThroughTheLiveDestination() public {
        if (!forked) return;
        uint64 deadline = uint64(block.timestamp) + 1 hours;
        IDlnDestination.Order memory order = _depositOrder(dave, 500 * ONE, 499 * ONE, HOOK_GAS, deadline);
        bytes32 orderId = destination.getOrderId(order);
        uint256 fee = connector.messageFee();

        vm.prank(stranger);
        vm.expectRevert(EvmTronConnector.DeadlineNotReached.selector);
        connector.cancelDepositOrder{value: fee}(order, 0);

        vm.warp(deadline + 1);
        vm.prank(stranger);
        vm.expectRevert(bytes4(keccak256("TransferAmountNotCoverFees()")));
        connector.cancelDepositOrder{value: fee - 1}(order, 0);

        vm.recordLogs();
        vm.prank(stranger);
        connector.cancelDepositOrder{value: fee}(order, 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_takeStatus(orderId), TAKE_SENT_CANCEL);

        // What the gate carries to TRON: DlnSource there is told to refund
        // this order to the account the order names.
        assertTrue(
            _emittedBy(logs, GATE, abi.encodeWithSelector(ILiveDlnSource.claimCancel.selector, orderId, dave)),
            "the cancel does not refund the depositor"
        );
        assertTrue(_emittedBy(logs, GATE, destination.dlnSourceAddresses(TRON)), "the cancel is not for DlnSource on TRON");
        assertEq(address(connector).balance, 0);

        // A cancelled order can be neither filled nor cancelled again.
        vm.prank(taker, taker);
        vm.expectRevert(bytes4(keccak256("IncorrectOrderStatus()")));
        destination.fulfillOrder(order, 499 * ONE, orderId, "", taker, taker);
        vm.prank(stranger);
        vm.expectRevert(bytes4(keccak256("IncorrectOrderStatus()")));
        connector.cancelDepositOrder{value: fee}(order, 0);
    }

    /// @dev An order that names no cancel beneficiary, which is how the
    ///      deBridge API builds one by default, is refunded to its maker.
    function testOrderWithoutACancelBeneficiaryRefundsItsMaker() public {
        if (!forked) return;
        uint64 deadline = uint64(block.timestamp) + 1 hours;
        IDlnDestination.Order memory order = _depositOrder(dave, 500 * ONE, 499 * ONE, HOOK_GAS, deadline);
        order.allowedCancelBeneficiarySrc = bytes("");
        bytes32 orderId = destination.getOrderId(order);

        vm.warp(deadline + 1);
        uint256 fee = connector.messageFee();
        vm.recordLogs();
        vm.prank(stranger);
        connector.cancelDepositOrder{value: fee}(order, 0);
        assertTrue(
            _emittedBy(
                vm.getRecordedLogs(),
                GATE,
                abi.encodeWithSelector(ILiveDlnSource.claimCancel.selector, orderId, dave)
            ),
            "the cancel does not refund the maker"
        );
    }

    function testFilledDepositCannotBeCancelledOnTheLiveDestination() public {
        if (!forked) return;
        uint64 deadline = uint64(block.timestamp) + 1 hours;
        IDlnDestination.Order memory order = _depositOrder(dave, 500 * ONE, 499 * ONE, HOOK_GAS, deadline);
        _fill(order, 499 * ONE);
        vm.warp(deadline + 1);
        uint256 fee = connector.messageFee();
        vm.prank(stranger);
        vm.expectRevert(bytes4(keccak256("IncorrectOrderStatus()")));
        connector.cancelDepositOrder{value: fee}(order, 0);
    }

    /*//////////////////////////////////////////////////////////////
                                  PAYOUT
    //////////////////////////////////////////////////////////////*/

    function testPayoutOrderOnTheLiveSourceIsCancelledAndReopened() public {
        if (!forked) return;
        uint256 shares = _depositAndFinalize(dave, 1_000 * ONE);
        _deliverRedeem(1, dave, erin, shares, 950 * ONE);
        _cycle();
        connector.claimPayout(1);
        uint256 assets = connector.getPayout(1).assets;
        assertGt(assets, 990 * ONE);

        // The connector creates the order on the live DlnSource.
        uint256 fee = connector.orderFee();
        uint256 nonceBefore = source.masterNonce(keeper);
        vm.prank(keeper, keeper);
        vm.expectRevert(abi.encodeWithSelector(EvmTronConnector.WrongFee.selector, fee - 1, fee));
        connector.settlePayout{value: fee - 1}(1, 960 * ONE);

        vm.recordLogs();
        vm.prank(keeper, keeper);
        bytes32 orderId = connector.settlePayout{value: fee}(1, 960 * ONE);
        IDlnDestination.Order memory order = _createdOrder(vm.getRecordedLogs(), orderId);
        _checkPayoutOrder(order, orderId, nonceBefore, assets);
        assertEq(usdc.balanceOf(address(connector)), 0);
        assertEq(address(connector).balance, 0);

        vm.expectRevert(EvmTronConnector.OrderNotCancelled.selector);
        connector.reopenPayout(1);

        // The cancel the gateway sends from TRON arrives through the live
        // call proxy, and the live DlnSource refunds everything it took.
        _deliver(
            DLN_SOURCE,
            abi.encodeWithSelector(ILiveDlnSource.claimCancel.selector, orderId, address(connector)),
            source.dlnDestinationAddresses(TRON)
        );
        assertEq(_giveStatus(orderId), GIVE_CLAIMED_CANCEL);
        assertEq(usdc.balanceOf(address(connector)), assets, "the refund is not the full give amount");
        assertEq(address(connector).balance, fee, "the order fee was not refunded");

        connector.reopenPayout(1);
        assertEq(uint8(connector.getPayout(1).state), uint8(EvmTronConnector.PayoutState.Ready));
        assertEq(connector.pendingPayoutAssets(), assets);
        assertEq(connector.nativeOwed(keeper), fee);

        uint256 keeperBefore = keeper.balance;
        vm.prank(keeper);
        connector.withdrawNative(payable(keeper));
        assertEq(keeper.balance - keeperBefore, fee);
        assertEq(address(connector).balance, 0);

        // The controller gives up on TRON and takes the money on Base.
        _deliverToConnector(
            ConnectorCodec.encodePayoutUpdate(
                ConnectorCodec.PayoutUpdate({
                    payoutId: 1,
                    sender: dave,
                    seq: 1,
                    toBase: true,
                    receiver: erin,
                    minAssetsOut: 0
                })
            ),
            abi.encodePacked(gateway),
            TRON
        );
        vm.prank(stranger);
        connector.settlePayout(1, 0);
        assertEq(usdc.balanceOf(erin), assets);
        assertEq(usdc.balanceOf(address(connector)), 0);
    }

    function _checkPayoutOrder(
        IDlnDestination.Order memory order,
        bytes32 orderId,
        uint256 nonceBefore,
        uint256 assets
    ) internal view {
        // The order as TRON will see it. Its authority is the gateway, a
        // cancel can only refund the connector, and the id the gateway would
        // compute for it is the id DlnSource holds the money under.
        assertEq(order.makerOrderNonce, nonceBefore);
        assertEq(order.makerSrc, abi.encodePacked(keeper));
        assertEq(order.giveChainId, BASE);
        assertEq(order.giveTokenAddress, abi.encodePacked(USDC));
        assertEq(order.takeChainId, TRON);
        assertEq(order.takeTokenAddress, abi.encodePacked(TRON_USDT));
        assertEq(order.takeAmount, 960 * ONE);
        assertEq(order.receiverDst, abi.encodePacked(erin));
        assertEq(order.givePatchAuthoritySrc, abi.encodePacked(address(connector)));
        assertEq(order.orderAuthorityAddressDst, abi.encodePacked(gateway));
        assertEq(order.allowedTakerDst.length, 0);
        assertEq(order.allowedCancelBeneficiarySrc, abi.encodePacked(address(connector)));
        assertEq(order.externalCall.length, 0);
        assertEq(destination.getOrderId(order), orderId, "the gateway would cancel another order");
        assertEq(DlnOrderCodec.orderId(order), orderId, "the test double computes another order id");

        (
            uint8 status,
            uint160 giveToken,
            uint88 nativeFixFee,
            uint48 takeChainId,
            uint208 percentFee,
            uint256 giveAmount,
            ,

        ) = IDlnSource(DLN_SOURCE).giveOrders(orderId);
        assertEq(status, GIVE_CREATED);
        assertEq(address(giveToken), USDC);
        assertEq(nativeFixFee, connector.orderFee());
        assertEq(takeChainId, TRON);
        assertEq(order.giveAmount, giveAmount);
        assertEq(giveAmount + percentFee, assets, "DlnSource holds another amount than the payout");
        assertEq(percentFee, (assets * 4) / 10_000, "the protocol fee is not 4 bps");
    }

    /*//////////////////////////////////////////////////////////////
                             MESSAGE ORIGIN
    //////////////////////////////////////////////////////////////*/

    /// @dev The live call proxy exposes the origin of the message it is
    ///      executing, and the connector acts on the gateway's messages only.
    function testConnectorAcceptsOnlyTheGatewayThroughTheLiveCallProxy() public {
        if (!forked) return;
        uint256 shares = _depositAndFinalize(dave, 1_000 * ONE);
        bytes memory redeem = ConnectorCodec.encodeRedeem(
            ConnectorCodec.Redeem({redeemId: 1, owner: dave, receiver: dave, shares: shares, minAssetsOut: 1})
        );
        bytes4 failed = bytes4(keccak256("ExternalCallFailed()"));

        // another sender on TRON
        vm.expectRevert(failed);
        this.deliverToConnector(redeem, abi.encodePacked(attacker), TRON);
        // the gateway's address on another chain
        vm.expectRevert(failed);
        this.deliverToConnector(redeem, abi.encodePacked(gateway), 1);
        // a sender that only starts with the gateway's address
        vm.expectRevert(failed);
        this.deliverToConnector(redeem, abi.encodePacked(gateway, uint8(0)), TRON);
        // anyone calling the connector directly
        vm.prank(attacker);
        vm.expectRevert();
        connector.receiveMessage(redeem);
        assertEq(connector.allocatedShares(), shares);

        _deliverToConnector(redeem, abi.encodePacked(gateway), TRON);
        assertEq(connector.allocatedShares(), 0);
        assertEq(uint8(connector.getPayout(1).state), uint8(EvmTronConnector.PayoutState.Requested));

        // the proxy keeps no origin between messages
        address proxy = IDeBridgeGate(GATE).callProxy();
        vm.prank(proxy);
        vm.expectRevert();
        connector.receiveMessage(redeem);
    }

    /*//////////////////////////////////////////////////////////////
                                 HOOK GAS
    //////////////////////////////////////////////////////////////*/

    /// @dev The hook alone, as the first thing this transaction touches: every
    ///      account and slot is cold, live USDC included. In a fulfilment the
    ///      token and the executor's balance are already warm, so this is the
    ///      upper bound of what the hook costs there.
    function testHookGasFromColdWithLiveUsdc() public {
        if (!forked) return;
        vm.prank(stranger);
        uint256 gasBefore = gasleft();
        connector.onDeposit(bytes32("gas"), dave, type(uint64).max);
        uint256 used = gasBefore - gasleft();
        emit log_named_uint("onDeposit, first deposit, everything cold, live USDC, gas", used);
        assertEq(connector.getDeposit(1).assets, 998 * ONE);
        assertLt(used, (uint256(HOOK_GAS) * 6) / 10, "the hook is too close to its gas allowance");
    }

    /// @dev The live executor passes the hook exactly the gas the order
    ///      names. A first deposit from cold fits in 60% of the default.
    function testColdFulfilmentFitsInSixtyPercentOfTheDefaultHookGas() public {
        if (!forked) return;
        IDlnDestination.Order memory order = _depositOrder(
            dave,
            1_000 * ONE,
            997 * ONE,
            (HOOK_GAS * 6) / 10,
            type(uint64).max
        );
        bytes32 orderId = DlnOrderCodec.orderId(order);
        vm.prank(taker, taker);
        uint256 gasBefore = gasleft();
        destination.fulfillOrder(order, 998 * ONE, orderId, "", taker, taker);
        uint256 used = gasBefore - gasleft();
        emit log_named_uint("whole fulfilment with the hook, from cold, gas", used);
        assertEq(connector.getDeposit(1).assets, 998 * ONE);
    }

    /// @dev And with too little, the fulfilment fails as a whole. The live
    ///      executor's answer to a failed hook is to send the money to the
    ///      envelope's fallback address on Base; it is the envelope's demand
    ///      for success that makes the adapter revert all of it instead.
    function testFulfilmentWithTooLittleHookGasFailsWhole() public {
        if (!forked) return;
        IDlnDestination.Order memory order = _depositOrder(dave, 1_000 * ONE, 997 * ONE, 100_000, type(uint64).max);
        bytes32 orderId = DlnOrderCodec.orderId(order);
        uint256 takerBefore = usdc.balanceOf(taker);
        vm.prank(taker, taker);
        vm.expectRevert(
            abi.encodeWithSignature(
                "FailedExecuteExternalCall(bytes32,address,bytes)",
                orderId,
                executor_,
                bytes("")
            )
        );
        destination.fulfillOrder(order, 998 * ONE, orderId, "", taker, taker);
        assertEq(usdc.balanceOf(taker), takerBefore);
        assertEq(usdc.balanceOf(dave), 0, "the fallback address received the deposit");
        assertEq(connector.depositCount(), 0);
        assertEq(_takeStatus(orderId), TAKE_NOT_SET);
    }

    /*//////////////////////////////////////////////////////////////
                                 HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @dev A deposit order as DlnSource on TRON records it.
    function _depositOrder(
        address user,
        uint256 give,
        uint256 take,
        uint32 hookGas,
        uint64 deadline
    ) internal returns (IDlnDestination.Order memory order) {
        order = IDlnDestination.Order({
            makerOrderNonce: ++orderNonce,
            makerSrc: abi.encodePacked(user),
            giveChainId: TRON,
            giveTokenAddress: abi.encodePacked(TRON_USDT),
            giveAmount: give - (give * 4) / 10_000,
            takeChainId: BASE,
            takeTokenAddress: abi.encodePacked(USDC),
            takeAmount: take,
            receiverDst: abi.encodePacked(address(connector)),
            givePatchAuthoritySrc: abi.encodePacked(user),
            orderAuthorityAddressDst: abi.encodePacked(address(connector)),
            allowedTakerDst: bytes(""),
            allowedCancelBeneficiarySrc: abi.encodePacked(user),
            externalCall: connector.depositHook(hookGas, bytes32("deposit"), user, deadline)
        });
    }

    function _fill(IDlnDestination.Order memory order, uint256 amount) internal {
        bytes32 orderId = DlnOrderCodec.orderId(order);
        vm.prank(taker, taker);
        destination.fulfillOrder(order, amount, orderId, "", taker, taker);
    }

    function _depositAndFinalize(address user, uint256 amount) internal returns (uint256 shares) {
        IDlnDestination.Order memory order = _depositOrder(
            user,
            amount,
            amount,
            HOOK_GAS,
            uint64(block.timestamp) + 1 hours
        );
        _fill(order, amount);
        _cycle();
        uint256[] memory ids = new uint256[](1);
        ids[0] = connector.depositCount();
        uint256 fee = connector.messageFee();
        vm.prank(keeper);
        connector.finalizeDeposits{value: fee}(ids);
        shares = connector.getDeposit(ids[0]).shares;
    }

    function _deliverRedeem(
        uint256 redeemId,
        address controller,
        address receiver,
        uint256 shares,
        uint256 minAssetsOut
    ) internal {
        _deliverToConnector(
            ConnectorCodec.encodeRedeem(
                ConnectorCodec.Redeem({
                    redeemId: redeemId,
                    owner: controller,
                    receiver: receiver,
                    shares: shares,
                    minAssetsOut: minAssetsOut
                })
            ),
            abi.encodePacked(gateway),
            TRON
        );
    }

    /// @dev External so a test can expect it to revert.
    function deliverToConnector(bytes memory payload, bytes memory nativeSender, uint256 chainIdFrom) external {
        _deliverToConnector(payload, nativeSender, chainIdFrom);
    }

    function _deliverToConnector(bytes memory payload, bytes memory nativeSender, uint256 chainIdFrom) internal {
        _deliverFrom(
            address(connector),
            abi.encodeCall(IPeerMessageReceiver.receiveMessage, (payload)),
            nativeSender,
            chainIdFrom
        );
    }

    function _deliver(address target, bytes memory data, bytes memory nativeSender) internal {
        _deliverFrom(target, data, nativeSender, TRON);
    }

    /// @dev What the gate does with a message once the validators' signatures
    ///      check out. A message's value travels as the source chain's native
    ///      coin, which is a wrapped token here, so the gate uses `callERC20`;
    ///      the proxy calls the target without native value.
    function _deliverFrom(
        address target,
        bytes memory data,
        bytes memory nativeSender,
        uint256 chainIdFrom
    ) internal {
        address proxy = IDeBridgeGate(GATE).callProxy();
        vm.prank(GATE);
        bool executed = ILiveCallProxy(proxy).callERC20(
            WETH,
            address(0xdead),
            target,
            data,
            MESSAGE_FLAGS,
            nativeSender,
            chainIdFrom
        );
        assertTrue(executed, "the call proxy reported a failed call");
    }

    function _takeStatus(bytes32 orderId) internal view returns (uint8 status) {
        (status, , , ) = destination.takeOrders(orderId);
    }

    function _giveStatus(bytes32 orderId) internal view returns (uint8 status) {
        (status, , , , , , , ) = IDlnSource(DLN_SOURCE).giveOrders(orderId);
    }

    /// @dev The order exactly as DlnSource published it, which is where the
    ///      keeper and the payee get it from to cancel it on TRON.
    function _createdOrder(
        Vm.Log[] memory logs,
        bytes32 orderId
    ) internal pure returns (IDlnDestination.Order memory order) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != DLN_SOURCE || logs[i].topics[0] != CREATED_ORDER_TOPIC) continue;
            bytes32 loggedId;
            (order, loggedId, , , , , ) = abi.decode(
                logs[i].data,
                (IDlnDestination.Order, bytes32, bytes, uint256, uint256, uint32, bytes)
            );
            require(loggedId == orderId, "DlnSource published another order id");
            return order;
        }
        revert("DlnSource published no order");
    }

    /// @dev True if `emitter` logged an event whose data contains `needle`.
    function _emittedBy(Vm.Log[] memory logs, address emitter, bytes memory needle) internal pure returns (bool) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == emitter && _contains(logs[i].data, needle)) return true;
        }
        return false;
    }

    function _contains(bytes memory haystack, bytes memory needle) internal pure returns (bool) {
        uint256 length = needle.length;
        if (length == 0 || haystack.length < length) return false;
        bytes32 wanted = keccak256(needle);
        uint256 last = haystack.length - length;
        for (uint256 start; start <= last; ++start) {
            bytes32 found;
            assembly ("memory-safe") {
                found := keccak256(add(add(haystack, 0x20), start), length)
            }
            if (found == wanted) return true;
        }
        return false;
    }
}
