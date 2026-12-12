// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Test, console} from "forge-std/Test.sol";
import {IEpochVault} from "../../contracts/tick/interfaces/IEpochVault.sol";
import {EvmTronConnector} from "../../contracts/connectors/EvmTronConnector.sol";
import {IDlnDestination} from "../../contracts/connectors/interfaces/IDlnDestination.sol";
import {TronEntryHarness} from "./TronEntryHarness.sol";
import {DlnOrderCodec, MockDeBridgeGate} from "./mocks/MockDeBridge.sol";

/**
 * @notice Drives both sides of the TRON entry through their public entry
 *         points in random order: users deposit, redeem and redirect payouts,
 *         takers fill or ignore orders, messages and cancels are relayed late,
 *         out of order or not at all, third parties claim for the connector in
 *         the vault, an attacker deposits directly and forges payout updates,
 *         and the vault's share price moves. Ghost variables follow what is in
 *         flight between the chains.
 */
contract TronEntryHandler is TronEntryHarness {
    enum OrderState {
        Open,
        Filled,
        CancelSent,
        Refunded
    }

    struct DepositOrder {
        bytes order; // abi.encode(IDlnDestination.Order)
        address user;
        uint256 assets;
        uint64 deadline;
        OrderState state;
        uint256 cancelIndex;
    }

    struct PayoutTrack {
        bool filled;
        bool cancelSent;
        bool cancelRelayed;
        uint256 cancelIndex;
    }

    address[3] internal actors;
    address[6] internal feePayers;

    DepositOrder[] internal orders;
    uint256[] internal payoutIds;
    mapping(uint256 payoutId => PayoutTrack) internal payoutTrack;
    mapping(uint256 payoutId => address) internal payoutOwner;

    // messages in flight
    uint256[] internal pendingAcks; // indices in the Base gate
    mapping(uint256 index => uint256) internal ackShares;
    uint256[] internal pendingToBase; // indices in the TRON gate
    mapping(uint256 index => uint256) internal toBaseShares;

    // ghosts
    uint256 public ghostPendingAckShares; // counted on Base, not minted on TRON yet
    uint256 public ghostPendingRedeemShares; // burned on TRON, not counted on Base yet
    string public ghostViolation;
    bool public drained;

    uint256 public statDeposits;
    uint256 public statFills;
    uint256 public statForged;
    uint256 public statRefunds;
    uint256 public statFinalized;
    uint256 public statRedeems;
    uint256 public statPayoutOrders;
    uint256 public statPayoutFills;
    uint256 public statPayoutCancels;
    uint256 public statReopens;
    uint256 public statUpdates;
    uint256 public statPaidOnBase;
    uint256 public statStuck;
    uint256 public statRetries;

    function init() external {
        setUp();
        // Another depositor of the vault, who stays. Without it the vault
        // would hold little besides the TRON money, and one step of yield
        // would move the share price past the accountant's circuit breaker.
        _seedSystem(1_000_000 * ONE, 0);
        actors = [dave, erin, carol];
        feePayers = [keeper, stranger, dave, erin, carol, attacker];

        // Every run starts in the middle of things, so that the far end of
        // the redeem path is within reach of a short sequence: two holders,
        // one redemption cleared and waiting to be paid, one still in flight.
        this.deposit(0, 20_000 * ONE, 1 days, 0);
        this.deposit(1, 30_000 * ONE, 1 days, 1);
        this.fill(0, 0);
        this.fill(1, 0);
        this.cycle();
        this.finalize(0, 6);
        this.relayAck(0);
        this.redeem(0, 4_000, 9_000, 0);
        this.relayToBase(0);
        this.cycle();
        this.redeem(1, 5_000, 9_000, 1);
        require(statFills == 2 && statFinalized == 2 && statRedeems == 2, "seed scenario did not run");
    }

    /*//////////////////////////////////////////////////////////////
                             TRON: DEPOSIT SIDE
    //////////////////////////////////////////////////////////////*/

    function deposit(uint256 actorSeed, uint256 amount, uint256 ttl, uint256 receiverSeed) external {
        address user = actors[actorSeed % 3];
        amount = bound(amount, 10 * ONE, 50_000 * ONE);
        uint64 deadline = uint64(block.timestamp + bound(ttl, 10 minutes, 2 days));
        (, IDlnDestination.Order memory order) = _tronDeposit(
            user,
            amount,
            amount - amount / 100,
            deadline,
            actors[receiverSeed % 3]
        );
        orders.push(
            DepositOrder({
                order: abi.encode(order),
                user: user,
                assets: amount,
                deadline: deadline,
                state: OrderState.Open,
                cancelIndex: 0
            })
        );
        statDeposits++;
    }

    /// @dev A taker tries to fill any order, whatever its state. Only an open
    ///      order may take the fill.
    function fill(uint256 seed, uint256 bonus) external {
        uint256 count = orders.length;
        if (count == 0) return;
        DepositOrder storage tracked = orders[seed % count];
        IDlnDestination.Order memory order = abi.decode(tracked.order, (IDlnDestination.Order));
        uint256 amount = order.takeAmount + bound(bonus, 0, 3 * ONE);

        usdc.mint(taker, amount);
        vm.prank(taker);
        usdc.approve(address(baseDlnDestination), amount);
        vm.prank(taker, taker);
        try baseDlnDestination.fulfillOrder(order, amount, DlnOrderCodec.orderId(order), "", taker, taker) {
            if (tracked.state != OrderState.Open) ghostViolation = "an order was filled twice or after its cancel";
            if (block.timestamp > tracked.deadline) ghostViolation = "an order was filled after its deadline";
            tracked.state = OrderState.Filled;
            statFills++;
        } catch {}
    }

    /// @dev Anyone tries to cancel any order. Only an open order past its
    ///      deadline may be cancelled.
    function cancelOrder(uint256 seed) external {
        uint256 count = orders.length;
        if (count == 0) return;
        DepositOrder storage tracked = orders[seed % count];
        IDlnDestination.Order memory order = abi.decode(tracked.order, (IDlnDestination.Order));
        uint256 index = baseDlnDestination.cancelCount();

        vm.deal(stranger, stranger.balance + BASE_FEE);
        vm.prank(stranger);
        try connector.cancelDepositOrder{value: BASE_FEE}(order, 0) {
            if (tracked.state != OrderState.Open) ghostViolation = "a filled or cancelled order was cancelled";
            if (block.timestamp <= tracked.deadline) ghostViolation = "an order was cancelled before its deadline";
            tracked.state = OrderState.CancelSent;
            tracked.cancelIndex = index;
        } catch {}
    }

    function relayOrderCancel(uint256 seed) external {
        uint256 count = orders.length;
        for (uint256 step; step < count && step < 24; ++step) {
            DepositOrder storage tracked = orders[((seed % count) + step) % count];
            if (tracked.state != OrderState.CancelSent) continue;
            _refund(tracked);
            return;
        }
    }

    function _refund(DepositOrder storage tracked) internal {
        uint256 usdtBefore = usdt.balanceOf(tracked.user);
        uint256 nativeBefore = tracked.user.balance;
        if (!_relayDepositCancel(tracked.cancelIndex)) ghostViolation = "a cancel was sent and nothing was refunded";
        if (usdt.balanceOf(tracked.user) - usdtBefore != tracked.assets) ghostViolation = "a refund was not in full";
        if (tracked.user.balance - nativeBefore != TRON_FEE) ghostViolation = "the order fee was not refunded";
        tracked.state = OrderState.Refunded;
        statRefunds++;
    }

    /*//////////////////////////////////////////////////////////////
                             BASE: DEPOSIT SIDE
    //////////////////////////////////////////////////////////////*/

    /// @dev The attacker calls the hook directly, naming a user as receiver.
    function forgedDeposit(uint256 amount, uint256 receiverSeed) external {
        amount = bound(amount, 1, 2_000 * ONE);
        usdc.mint(attacker, amount);
        vm.prank(attacker);
        usdc.approve(address(connector), amount);
        vm.prank(attacker);
        try connector.onDeposit(bytes32("forged"), actors[receiverSeed % 3], uint64(block.timestamp) + 1) {
            statForged++;
        } catch {
            vm.prank(attacker);
            usdc.approve(address(connector), 0);
        }
    }

    function finalize(uint256 seed, uint256 size) external {
        uint256 total = connector.depositCount();
        if (total == 0) return;
        size = bound(size, 1, 6);
        uint256[] memory ids = new uint256[](size);
        uint256 found;
        for (uint256 step; step < total && step < 48 && found < size; ++step) {
            uint256 id = ((((seed % total) + step) % total) + 1);
            if (_finalizable(id)) ids[found++] = id;
        }
        if (found == 0) return;
        assembly ("memory-safe") {
            mstore(ids, found)
        }
        _finalizeTracked(ids);
    }

    function _finalizable(uint256 depositId) internal view returns (bool) {
        EvmTronConnector.DepositRecord memory record = connector.getDeposit(depositId);
        if (record.state != EvmTronConnector.DepositState.Queued) return false;
        IEpochVault.Request memory request = vault.getRequest(record.vaultRequestId);
        if (request.status == IEpochVault.RequestStatus.Claimed) return true;
        return
            request.status == IEpochVault.RequestStatus.Requested &&
            vault.getEpoch(request.epoch).depositsCleared;
    }

    function _finalizeTracked(uint256[] memory ids) internal {
        uint256 index = _finalize(ids);
        uint256 shares;
        for (uint256 i; i < ids.length; ++i) shares += connector.getDeposit(ids[i]).shares;
        pendingAcks.push(index);
        ackShares[index] = shares;
        ghostPendingAckShares += shares;
        statFinalized += ids.length;
    }

    function relayAck(uint256 seed) external {
        uint256 count = pendingAcks.length;
        if (count == 0) return;
        _relayAckAt(seed % count);
    }

    function _relayAckAt(uint256 position) internal {
        uint256 index = pendingAcks[position];
        _relayToTron(index);
        ghostPendingAckShares -= ackShares[index];
        pendingAcks[position] = pendingAcks[pendingAcks.length - 1];
        pendingAcks.pop();
    }

    /// @dev A deposit left in a closed epoch nobody cleared for the whole delay.
    function stickAndCancel(uint256 seed) external {
        uint256 total = connector.depositCount();
        if (total == 0) return;
        try vault.closeEpoch() {} catch {}
        _advance(STUCK_DELAY + 1);
        for (uint256 step; step < total && step < 24; ++step) {
            uint256 id = ((((seed % total) + step) % total) + 1);
            try connector.cancelStuckDeposit(id) returns (uint256 payoutId) {
                payoutIds.push(payoutId);
                payoutOwner[payoutId] = connector.getPayout(payoutId).controller;
                statStuck++;
                return;
            } catch {}
        }
    }

    /*//////////////////////////////////////////////////////////////
                              TRON: REDEEM SIDE
    //////////////////////////////////////////////////////////////*/

    function redeem(uint256 actorSeed, uint256 bps, uint256 minBps, uint256 receiverSeed) external {
        address user = actors[actorSeed % 3];
        uint256 shares = (shareToken.balanceOf(user) * bound(bps, 1, 10_000)) / 10_000;
        if (shares < gateway.minRedeemShares()) return;
        uint256 minOut = (shares * bound(minBps, 1, 9_900)) / 10_000;
        if (minOut == 0) minOut = 1;
        (uint256 redeemId, uint256 index) = _tronRedeem(user, shares, minOut, actors[receiverSeed % 3]);
        payoutIds.push(redeemId);
        payoutOwner[redeemId] = user;
        pendingToBase.push(index);
        toBaseShares[index] = shares;
        ghostPendingRedeemShares += shares;
        statRedeems++;
    }

    /// @dev The controller changes the terms of a payout, or the attacker
    ///      tries to redirect someone else's to itself.
    function updatePayout(uint256 seed, bool toBase, uint256 receiverSeed, uint256 minOut, bool forged) external {
        uint256 count = payoutIds.length;
        if (count == 0) return;
        uint256 payoutId = payoutIds[seed % count];
        address sender = forged ? attacker : payoutOwner[payoutId];
        address receiver = forged ? attacker : actors[receiverSeed % 3];
        uint256 index = _tronUpdatePayout(sender, payoutId, toBase, receiver, bound(minOut, 1, 60_000 * ONE));
        pendingToBase.push(index);
        if (!forged) statUpdates++;
    }

    function relayToBase(uint256 seed) external {
        uint256 count = pendingToBase.length;
        if (count == 0) return;
        _relayToBaseAt(seed % count);
    }

    /// @dev A message the connector rejects stays claimable, as on the gate.
    function _relayToBaseAt(uint256 position) internal returns (bool delivered) {
        uint256 index = pendingToBase[position];
        MockDeBridgeGate.Message memory message = tronGate.getMessage(index);
        try baseGate.deliver(TRON, abi.encodePacked(message.sender), _toAddress(message.target), message.data) {
            ghostPendingRedeemShares -= toBaseShares[index];
            pendingToBase[position] = pendingToBase[pendingToBase.length - 1];
            pendingToBase.pop();
            return true;
        } catch {
            return false;
        }
    }

    function cancelPayoutOrder(uint256 seed, bool byKeeper) external {
        (bool found, uint256 payoutId) = _pickPayout(seed, EvmTronConnector.PayoutState.Bridging);
        if (!found) return;
        PayoutTrack storage track = payoutTrack[payoutId];
        IDlnDestination.Order memory order = baseDlnSource.getOrder(connector.getPayout(payoutId).orderId);
        address caller = byKeeper ? keeper : _toAddress(order.receiverDst);
        uint256 index = tronDlnDestination.cancelCount();

        vm.deal(caller, caller.balance + TRON_FEE);
        vm.prank(caller);
        try gateway.cancelPayoutOrder{value: TRON_FEE}(order, 0) {
            if (track.filled || track.cancelSent) ghostViolation = "a delivered or cancelled payout order was cancelled";
            track.cancelSent = true;
            track.cancelIndex = index;
            statPayoutCancels++;
        } catch {}
    }

    function fillPayout(uint256 seed) external {
        (bool found, uint256 payoutId) = _pickPayout(seed, EvmTronConnector.PayoutState.Bridging);
        if (!found) return;
        _fillPayoutTracked(payoutId);
    }

    function _fillPayoutTracked(uint256 payoutId) internal {
        PayoutTrack storage track = payoutTrack[payoutId];
        IDlnDestination.Order memory order = baseDlnSource.getOrder(connector.getPayout(payoutId).orderId);
        address receiver = _toAddress(order.receiverDst);
        uint256 balanceBefore = usdt.balanceOf(receiver);

        usdt.mint(taker, order.takeAmount);
        vm.prank(taker);
        usdt.approve(address(tronDlnDestination), order.takeAmount);
        vm.prank(taker, taker);
        try tronDlnDestination.fulfillOrder(order, order.takeAmount, DlnOrderCodec.orderId(order), "", taker) {
            if (track.filled || track.cancelSent) ghostViolation = "a payout order was delivered twice or after its cancel";
            if (usdt.balanceOf(receiver) - balanceBefore != order.takeAmount) ghostViolation = "the payee was short-paid";
            if (receiver == attacker) ghostViolation = "a payout was delivered to the attacker";
            track.filled = true;
            statPayoutFills++;
        } catch {}
    }

    /*//////////////////////////////////////////////////////////////
                              BASE: REDEEM SIDE
    //////////////////////////////////////////////////////////////*/

    function relayPayoutCancel(uint256 seed) external {
        uint256 count = payoutIds.length;
        for (uint256 step; step < count && step < 24; ++step) {
            uint256 payoutId = payoutIds[((seed % count) + step) % count];
            PayoutTrack storage track = payoutTrack[payoutId];
            if (!track.cancelSent || track.cancelRelayed) continue;
            if (!_relayPayoutCancel(track.cancelIndex)) ghostViolation = "a payout cancel refunded nothing";
            track.cancelRelayed = true;
            return;
        }
    }

    function reopen(uint256 seed) external {
        (bool found, uint256 payoutId) = _pickPayout(seed, EvmTronConnector.PayoutState.Bridging);
        if (!found) return;
        PayoutTrack storage track = payoutTrack[payoutId];
        try connector.reopenPayout(payoutId) {
            if (!track.cancelRelayed) ghostViolation = "a payout was reopened while its order held the money";
            delete payoutTrack[payoutId];
            statReopens++;
        } catch {}
    }

    function retryRedeem(uint256 seed) external {
        (bool found, uint256 payoutId) = _pickPayout(seed, EvmTronConnector.PayoutState.Received);
        if (!found) return;
        try connector.retryRedeem(payoutId) {
            statRetries++;
        } catch {}
    }

    function claimPayout(uint256 seed) external {
        (bool found, uint256 payoutId) = _pickPayout(seed, EvmTronConnector.PayoutState.Requested);
        if (!found) return;
        try connector.claimPayout(payoutId) {} catch {}
    }

    function settle(uint256 seed, bool byKeeper, uint256 premium) external {
        (bool found, uint256 payoutId) = _pickPayout(seed, EvmTronConnector.PayoutState.Ready);
        if (!found) (found, payoutId) = _pickPayout(seed, EvmTronConnector.PayoutState.Requested);
        if (!found) return;
        _settleTracked(payoutId, byKeeper ? keeper : stranger, bound(premium, 0, 5 * ONE));
    }

    function _settleTracked(uint256 payoutId, address caller, uint256 premium) internal returns (bool settled) {
        EvmTronConnector.Payout memory payout = connector.getPayout(payoutId);
        if (payout.toBase) {
            uint256 balanceBefore = usdc.balanceOf(payout.receiver);
            vm.prank(caller, caller);
            try connector.settlePayout(payoutId, 0) {
                payout = connector.getPayout(payoutId);
                if (usdc.balanceOf(payout.receiver) - balanceBefore != payout.assets) {
                    ghostViolation = "a payout on Base was short";
                }
                if (payout.receiver == attacker) ghostViolation = "a payout was paid to the attacker";
                statPaidOnBase++;
                return true;
            } catch {
                return false;
            }
        }

        uint256 takeAmount = payout.minAssetsOut;
        if (caller == keeper && takeAmount != connector.UNSET_MIN_ASSETS()) takeAmount += premium;
        vm.deal(caller, caller.balance + BASE_FEE);
        vm.prank(caller, caller);
        try connector.settlePayout{value: BASE_FEE}(payoutId, takeAmount) {
            if (payout.minAssetsOut == connector.UNSET_MIN_ASSETS()) ghostViolation = "a payout was bridged without a minimum";
            if (caller != keeper && block.timestamp < uint256(connector.getPayout(payoutId).readyAt) + KEEPER_WINDOW) {
                ghostViolation = "a stranger bridged a payout inside the keeper window";
            }
            statPayoutOrders++;
            return true;
        } catch {
            return false;
        }
    }

    function withdrawNative(uint256 seed) external {
        address caller = feePayers[seed % feePayers.length];
        uint256 owed = connector.nativeOwed(caller);
        if (owed == 0) return;
        uint256 balanceBefore = caller.balance;
        vm.prank(caller);
        connector.withdrawNative(payable(caller));
        if (caller.balance - balanceBefore != owed) ghostViolation = "an order fee was not returned in full";
    }

    /*//////////////////////////////////////////////////////////////
                           THE WORLD AROUND THEM
    //////////////////////////////////////////////////////////////*/

    /// @dev The vault lets anyone claim for a receiver; someone does it for
    ///      the connector before the connector itself gets to it.
    function thirdPartyVaultClaim(uint256 seed, bool ofDeposit) external {
        uint256 requestId;
        if (ofDeposit) {
            uint256 total = connector.depositCount();
            if (total == 0) return;
            requestId = connector.getDeposit((seed % total) + 1).vaultRequestId;
        } else {
            (bool found, uint256 payoutId) = _pickPayout(seed, EvmTronConnector.PayoutState.Requested);
            if (!found) return;
            requestId = connector.getPayout(payoutId).vaultRequestId;
        }
        vm.prank(stranger);
        try vault.claim(requestId) {} catch {}
    }

    function cycle() external {
        _cycleTolerant();
    }

    function _cycleTolerant() internal {
        _advance(1 hours);
        try this.tryTick() {} catch {}
        _advance(1);
        try vault.closeEpoch() {} catch {}
        _advance(60);
        try this.tryTick() {} catch {}
        _advance(1);
        try vault.clearDeposits() {} catch {}
        try vault.clearRedeems() {} catch {}
    }

    function tryTick() external {
        require(msg.sender == address(this));
        _tick();
    }

    /// @dev What the vault's operators do after the accountant's circuit
    ///      breaker stopped clearing: ratify the Tick it held back and
    ///      unfreeze. The fixture makes this contract the timelock.
    function operatorRecovers() external {
        _recover();
    }

    function _recover() internal {
        if (accountant.quarantined()) accountant.ratifyTick(accountant.lastTickId());
        if (accountant.frozen()) {
            vm.prank(admin);
            accountant.unfreeze();
        }
    }

    /// @dev Brings the strategy money home, closes the open epoch and clears
    ///      every closed one. The vault clears one epoch per call, oldest
    ///      first, so a backlog takes as many calls as it has epochs.
    function _settleVault() internal {
        _recall(10_000);
        _advance(1 hours);
        try this.tryTick() {} catch {}
        _recover();
        _advance(1);
        try vault.closeEpoch() {} catch {}
        _advance(60);
        try this.tryTick() {} catch {}
        _recover();
        _advance(1);
        for (uint256 i; i < 256; ++i) {
            try vault.clearDeposits() {} catch {
                break;
            }
        }
        for (uint256 i; i < 256; ++i) {
            try vault.clearRedeems() {} catch {
                break;
            }
        }
    }

    function warp(uint256 dt) external {
        _advance(bound(dt, 1, 6 hours));
    }

    function togglePause() external {
        bool paused = connector.paused();
        vm.prank(owner);
        if (paused) connector.unpause();
        else connector.pause();
    }

    /// @dev The vault stops or resumes taking redemption requests.
    function toggleVaultRedeemPause() external {
        if (vault.paused(1)) {
            vm.prank(admin);
            vault.unpause(1);
        } else {
            vm.prank(guardian);
            vault.pause(1);
        }
    }

    function deploy(uint256 amount) external {
        amount = bound(amount, ONE, 100_000 * ONE);
        vm.prank(executor);
        try vault.pushToAgent(amount) {} catch {
            return;
        }
        vm.prank(executor);
        try hubAgent.allocate(amount) {} catch {}
    }

    function yieldOrLoss(uint256 amount, bool loss) external {
        uint256 held = hubSource.balanceOf(address(hubStrategy));
        if (held < 10_000) return;
        amount = bound(amount, 1, held / 10_000);
        if (loss) _loss(hubSource, address(hubStrategy), amount);
        else _yield(hubSource, address(hubStrategy), amount);
    }

    function recall(uint256 bps) external {
        _recall(bound(bps, 1, 10_000));
    }

    function _recall(uint256 bps) internal {
        uint256 shares = (hubAgent.strategyShares() * bps) / 10_000;
        if (shares != 0) {
            vm.prank(executor);
            try hubAgent.deallocateShares(shares, 0) {} catch {}
        }
        uint256 idle = usdc.balanceOf(address(hubAgent));
        if (idle != 0) {
            vm.prank(executor);
            try hubAgent.returnToVault(idle) {} catch {}
        }
    }

    /*//////////////////////////////////////////////////////////////
                               INVARIANTS
    //////////////////////////////////////////////////////////////*/

    function checkBacked() external view {
        _assertBacked();
    }

    /// @dev The connector's totals are exactly the sums of its records, and
    ///      the mirror differs from its backing exactly by what is in flight.
    function checkLedgers() external view {
        uint256 queuedAssets;
        uint256 total = connector.depositCount();
        for (uint256 id = 1; id <= total; ++id) {
            EvmTronConnector.DepositRecord memory record = connector.getDeposit(id);
            if (record.state == EvmTronConnector.DepositState.Queued) queuedAssets += record.assets;
        }
        assertEq(connector.pendingDepositAssets(), queuedAssets, "deposit queue total drifted");

        uint256 readyAssets;
        uint256 receivedShares;
        for (uint256 i; i < payoutIds.length; ++i) {
            EvmTronConnector.Payout memory payout = connector.getPayout(payoutIds[i]);
            if (payout.state == EvmTronConnector.PayoutState.Ready) readyAssets += payout.assets;
            if (payout.state == EvmTronConnector.PayoutState.Received) receivedShares += payout.shares;
            assertTrue(payout.receiver != attacker, "a payout names the attacker");
        }
        assertEq(connector.pendingPayoutAssets(), readyAssets, "payout total drifted");
        assertEq(connector.queuedRedeemShares(), receivedShares, "unqueued redemptions drifted");

        assertEq(
            connector.allocatedShares(),
            shareToken.totalSupply() + ghostPendingAckShares + ghostPendingRedeemShares,
            "mirror and backing differ by more than what is in flight"
        );

        uint256 owed;
        for (uint256 i; i < feePayers.length; ++i) owed += connector.nativeOwed(feePayers[i]);
        assertEq(connector.nativeOwedTotal(), owed, "owed native total drifted");

        assertEq(usdt.balanceOf(address(gateway)), 0, "the gateway holds USDT");
        assertEq(address(gateway).balance, 0, "the gateway holds native coin");
        assertEq(shareToken.balanceOf(attacker), 0, "the attacker holds the mirror");
        assertEq(bytes(ghostViolation).length, 0, ghostViolation);
    }

    /**
     * @notice From wherever the run has got to, lets everyone leave: relays
     *         what is in flight, refunds or fills every order, finalizes every
     *         deposit, redeems every mirror token and pays every payout. Then
     *         nothing may be left anywhere.
     * @dev Called from an invariant, whose state changes are discarded, so it
     *      does not disturb the run it inspects.
     */
    function drainAndCheck() external {
        drained = true;
        if (connector.paused()) {
            vm.prank(owner);
            connector.unpause();
        }
        if (vault.paused(1)) {
            vm.prank(admin);
            vault.unpause(1);
        }

        _relayEverything();
        _settleDepositOrders();
        _settleVault();
        _finalizeEverything();
        _relayEverything();

        // every holder leaves
        for (uint256 i; i < 3; ++i) {
            uint256 balance = shareToken.balanceOf(actors[i]);
            if (balance == 0) continue;
            vm.prank(owner);
            gateway.setMinRedeemShares(1);
            (uint256 redeemId, uint256 index) = _tronRedeem(actors[i], balance, 1, actors[i]);
            payoutIds.push(redeemId);
            payoutOwner[redeemId] = actors[i];
            pendingToBase.push(index);
            toBaseShares[index] = balance;
            ghostPendingRedeemShares += balance;
        }
        _relayEverything();
        _settleVault();
        _payEverything();

        assertEq(shareToken.totalSupply(), 0, "mirror tokens left after everyone redeemed");
        assertEq(connector.allocatedShares(), 0, "backing left without a mirror");
        assertEq(connector.queuedRedeemShares(), 0, "redemptions left unqueued");
        assertEq(connector.pendingDepositAssets(), 0, "deposits left in the queue");
        assertEq(connector.pendingPayoutAssets(), 0, "payouts left unpaid");
        assertEq(vault.balanceOf(address(connector)), 0, "vault shares left in the connector");
        assertEq(usdc.balanceOf(address(connector)), 0, "asset left in the connector");
        assertEq(ghostPendingAckShares, 0, "acknowledgements left in flight");
        assertEq(ghostPendingRedeemShares, 0, "redemptions left in flight");
        for (uint256 i; i < payoutIds.length; ++i) {
            EvmTronConnector.Payout memory payout = connector.getPayout(payoutIds[i]);
            assertTrue(
                payout.state == EvmTronConnector.PayoutState.Paid ||
                    (payout.state == EvmTronConnector.PayoutState.Bridging && payoutTrack[payoutIds[i]].filled),
                "a payout did not reach its receiver"
            );
        }
        assertEq(bytes(ghostViolation).length, 0, ghostViolation);
    }

    function _relayEverything() internal {
        // Twice over the TRON side, so an update that was ahead of its
        // redemption gets its second chance.
        for (uint256 pass; pass < 2; ++pass) {
            uint256 position;
            while (position < pendingToBase.length) {
                if (!_relayToBaseAt(position)) ++position;
            }
        }
        while (pendingAcks.length != 0) _relayAckAt(pendingAcks.length - 1);
    }

    /// @dev Open orders are left to expire and refunded; cancels already sent
    ///      are executed.
    function _settleDepositOrders() internal {
        _advance(2 days + 1);
        for (uint256 i; i < orders.length; ++i) {
            DepositOrder storage tracked = orders[i];
            if (tracked.state == OrderState.Open) {
                tracked.cancelIndex = _cancelDeposit(abi.decode(tracked.order, (IDlnDestination.Order)));
                tracked.state = OrderState.CancelSent;
            }
            if (tracked.state == OrderState.CancelSent) _refund(tracked);
        }
    }

    function _finalizeEverything() internal {
        uint256 total = connector.depositCount();
        uint256[] memory ids = new uint256[](16);
        uint256 found;
        for (uint256 id = 1; id <= total; ++id) {
            if (connector.getDeposit(id).state != EvmTronConnector.DepositState.Queued) continue;
            assertTrue(_finalizable(id), "a queued deposit could not be finalized");
            ids[found++] = id;
            if (found == 16 || id == total) {
                _finalizeChunk(ids, found);
                found = 0;
            }
        }
        if (found != 0) _finalizeChunk(ids, found);
    }

    function _finalizeChunk(uint256[] memory buffer, uint256 length) internal {
        uint256[] memory ids = new uint256[](length);
        for (uint256 i; i < length; ++i) ids[i] = buffer[i];
        _finalizeTracked(ids);
    }

    function _payEverything() internal {
        for (uint256 i; i < payoutIds.length; ++i) {
            uint256 payoutId = payoutIds[i];
            EvmTronConnector.Payout memory payout = connector.getPayout(payoutId);
            if (payout.state == EvmTronConnector.PayoutState.Received) {
                connector.retryRedeem(payoutId);
                _settleVault();
                payout = connector.getPayout(payoutId);
            }
            if (payout.state == EvmTronConnector.PayoutState.Bridging) {
                PayoutTrack storage track = payoutTrack[payoutId];
                if (track.filled) continue;
                if (!track.cancelSent) {
                    _fillPayoutTracked(payoutId);
                    continue;
                }
                if (!track.cancelRelayed) _relayPayoutCancel(track.cancelIndex);
                connector.reopenPayout(payoutId);
                delete payoutTrack[payoutId];
                payout = connector.getPayout(payoutId);
            }
            if (payout.state == EvmTronConnector.PayoutState.Requested) {
                connector.claimPayout(payoutId);
                payout = connector.getPayout(payoutId);
            }
            if (payout.state != EvmTronConnector.PayoutState.Ready) continue;

            // A payout nobody priced yet is taken on Base by its controller.
            if (!payout.toBase && payout.minAssetsOut == connector.UNSET_MIN_ASSETS()) {
                uint256 index = _tronUpdatePayout(payout.controller, payoutId, true, payout.controller, 0);
                MockDeBridgeGate.Message memory message = tronGate.getMessage(index);
                baseGate.deliver(TRON, abi.encodePacked(message.sender), _toAddress(message.target), message.data);
            }
            assertTrue(_settleTracked(payoutId, keeper, 0), "a ready payout could not be settled");
            if (connector.getPayout(payoutId).state == EvmTronConnector.PayoutState.Bridging) {
                _fillPayoutTracked(payoutId);
            }
        }
    }

    function _pickPayout(
        uint256 seed,
        EvmTronConnector.PayoutState state
    ) internal view returns (bool found, uint256 payoutId) {
        uint256 count = payoutIds.length;
        for (uint256 step; step < count && step < 32; ++step) {
            payoutId = payoutIds[((seed % count) + step) % count];
            if (connector.getPayout(payoutId).state == state) return (true, payoutId);
        }
        return (false, 0);
    }
}

contract TronEntryInvariantsTest is Test {
    TronEntryHandler internal h;
    uint256 internal checks;

    function setUp() public {
        h = new TronEntryHandler();
        h.init();
        bytes4[] memory selectors = new bytes4[](28);
        selectors[0] = h.deposit.selector;
        selectors[1] = h.fill.selector;
        selectors[2] = h.cancelOrder.selector;
        selectors[3] = h.relayOrderCancel.selector;
        selectors[4] = h.forgedDeposit.selector;
        selectors[5] = h.finalize.selector;
        selectors[6] = h.relayAck.selector;
        selectors[7] = h.stickAndCancel.selector;
        selectors[8] = h.redeem.selector;
        selectors[9] = h.updatePayout.selector;
        selectors[10] = h.relayToBase.selector;
        selectors[11] = h.cancelPayoutOrder.selector;
        selectors[12] = h.fillPayout.selector;
        selectors[13] = h.relayPayoutCancel.selector;
        selectors[14] = h.reopen.selector;
        selectors[15] = h.retryRedeem.selector;
        selectors[16] = h.claimPayout.selector;
        selectors[17] = h.settle.selector;
        selectors[18] = h.withdrawNative.selector;
        selectors[19] = h.thirdPartyVaultClaim.selector;
        selectors[20] = h.cycle.selector;
        selectors[21] = h.warp.selector;
        selectors[22] = h.togglePause.selector;
        selectors[23] = h.toggleVaultRedeemPause.selector;
        selectors[24] = h.deploy.selector;
        selectors[25] = h.yieldOrLoss.selector;
        selectors[26] = h.recall.selector;
        selectors[27] = h.operatorRecovers.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: selectors}));
        targetContract(address(h));
    }

    /// @dev The mirror never exceeds its backing, and the connector holds
    ///      every share, asset and coin it answers for. A handler call that
    ///      reverts fails the run: every action is written to tolerate what
    ///      the contracts may refuse, so a revert is a hole in the handler.
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_backed() public view {
        h.checkBacked();
    }

    /// @dev Totals equal the sums of the records, the mirror differs from the
    ///      backing exactly by what is in flight, the gateway holds nothing,
    ///      and none of the things that must never happen has happened.
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_ledgers() public view {
        h.checkLedgers();
    }

    /// @dev From any state the run reaches, everyone can leave and nothing is
    ///      left behind. The drain's own state changes are not kept. It walks
    ///      every order and payout the run has made, so its cost grows with
    ///      the square of the depth; the campaign is kept shorter for that.
    /// forge-config: default.invariant.runs = 96
    /// forge-config: default.invariant.depth = 128
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_everyoneCanLeave() public {
        assertFalse(h.drained(), "a drain leaked into the run");
        h.drainAndCheck();
    }

    /// @dev Evidence that the run exercised the system rather than no-ops.
    function afterInvariant() public view {
        console.log("deposits", h.statDeposits(), "fills", h.statFills());
        console.log("forged", h.statForged(), "refunds", h.statRefunds());
        console.log("finalized", h.statFinalized(), "redeems", h.statRedeems());
        console.log("payout orders", h.statPayoutOrders(), "delivered", h.statPayoutFills());
        console.log("payout cancels", h.statPayoutCancels(), "reopens", h.statReopens());
        console.log("updates", h.statUpdates(), "paid on Base", h.statPaidOnBase());
        console.log("stuck refunds", h.statStuck(), "redeem retries", h.statRetries());
    }
}
