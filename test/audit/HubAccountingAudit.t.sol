// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {TickFixture} from "../tick/TickFixture.sol";
import {NavSnapshot} from "../../contracts/tick/NavSnapshot.sol";
import {ITickAccountant} from "../../contracts/tick/interfaces/ITickAccountant.sol";
import {IEpochVault} from "../../contracts/tick/interfaces/IEpochVault.sol";
import {IEpochVaultAccounting} from "../../contracts/tick/interfaces/IEpochVaultAccounting.sol";
import {ChainAgent} from "../../contracts/crosschain/ChainAgent.sol";

/**
 * @title HubAccountingAudit
 * @notice Proofs of concept for the hub accounting findings of the
 *         2026-12-01 cross-chain audit (HUB-1 .. HUB-8), fork-free on the
 *         two-chain TickFixture.
 *         - HUB-1, HUB-2 and HUB-8 are FIXED on `fix/audit-core`; their tests are
 *           regression tests that assert the fixed behaviour. Each NatSpec keeps
 *           what the same scenario did on the audited commit `ebe0cac`.
 *         - HUB-3 .. HUB-7 are open (documented with recommended fixes); their
 *           tests PASS by demonstrating the current behaviour.
 */
contract HubAccountingAuditTest is TickFixture {
    /*//////////////////////////////////////////////////////////////
       HUB-1  Overdue (possibly lost) in-flight value is still paid out
    //////////////////////////////////////////////////////////////*/

    /// @dev A transfer that the accountant already flags as overdue keeps its
    ///      full `minReceive` in the bid NAV used by instant exits AND by queued
    ///      redemptions. A holder who reads the public flag exits at the
    ///      pre-write-down price; when the loss is finally written down and
    ///      ratified, the remaining holders absorb all of it.
    /// @dev On `ebe0cac` (audited): alice instant-exited 10k and queued the rest while
    ///      the Tick was flagged overdue, received 999,990 USDC, and bob was left with
    ///      ~750,010 after the write-down: ~125k of loss shifted onto him.
    ///      Fixed: exits are deferred while FLAG_OVERDUE_IN_FLIGHT is set, so the
    ///      redemption clears only at the post-write-down price and the two equal
    ///      holders share the loss equally.
    function testHUB1_Fixed_OverdueTransferDefersExitsSoTheLossIsShared() public {
        ITickAccountant.Config memory c = _defaultConfig();
        c.maxOverdueInFlight = 0; // production value
        accountant.setConfig(c);

        // two equal holders of ~1M each
        uint256 aliceShares = _seedSystem(1_000_000 * ONE, 0);
        uint256 bobId = _requestDeposit(bob, 1_000_000 * ONE);
        _cycle();
        uint256 bobShares = vault.claim(bobId);
        assertApproxEqRel(aliceShares, bobShares, 1e12);

        // 250k leaves the hub for the spoke and never arrives
        vm.prank(executor);
        vault.pushToAgent(250_000 * ONE);
        (bytes32 lost,) = _bridgeHubToSpoke(250_000 * ONE, 250_000 * ONE);

        _advance(1 hours + 1);
        uint64 t1 = _tick();
        assertTrue(accountant.getTick(t1).flags & accountant.FLAG_OVERDUE_IN_FLIGHT() != 0, "overdue flag is public");

        // (a) the instant exit is refused while the price still counts the overdue value
        vm.prank(alice);
        vm.expectRevert(IEpochVault.TickNotUsable.selector);
        vault.instantRedeem(10_000 * ONE, alice, alice, 0);

        // (b) the queued redemption cannot clear at that price either
        uint256 aliceUsdcBefore = usdc.balanceOf(alice);
        uint256 rid = _requestRedeem(alice, aliceShares);
        _advance(1 hours);
        _tick();
        vault.closeEpoch();
        _advance(60);
        _tick();
        _advance(1);
        vm.expectRevert(IEpochVault.TickNotUsable.selector);
        vault.clearRedeems();

        // the loss is recognized: write-down -> quarantine -> ADMIN ratifies (instant)
        vm.prank(admin);
        hubAgent.writeDown(lost, 250_000 * ONE, bytes32("lost"));
        _advance(60);
        uint64 t3 = _tick();
        assertEq(uint8(accountant.getTick(t3).status), uint8(ITickAccountant.TickStatus.Quarantined));
        vm.prank(admin);
        accountant.ratifyTick(t3);

        // now the redemption clears at the honest, post-loss price
        _advance(1);
        vault.clearRedeems();
        vault.claim(rid);
        uint256 aliceOut = usdc.balanceOf(alice) - aliceUsdcBefore;
        uint256 bobValue = (bobShares * accountant.getTick(t3).rateBid) / WAD;
        assertApproxEqRel(aliceOut, 875_000 * ONE, 1e15, "alice bears half of the loss");
        assertApproxEqRel(bobValue, 875_000 * ONE, 1e15, "bob bears the other half");
    }

    /*//////////////////////////////////////////////////////////////
       HUB-2  ADMIN-instant ratification ignores the offer side
    //////////////////////////////////////////////////////////////*/

    /// @dev `ratifyTick` lets ADMIN (no Timelock) ratify any quarantined Tick whose
    ///      BID is not above the last accepted one. A Tick quarantined for a spread
    ///      violation (offer far above bid) passes that test, and deposit clearing
    ///      then mints at the inflated OFFER: the epoch's depositors overpay and
    ///      the difference accrues to existing holders. maxSpread is bypassed.
    function testHUB2_Fixed_AdminRatifiedSpreadViolationCannotClearDeposits() public {
        _seedSystem(1_000_000 * ONE, 500_000 * ONE);
        uint256 bobId = _requestDeposit(bob, 100_000 * ONE);
        _advance(1 hours);
        _tick();
        vault.closeEpoch();
        _advance(60);

        (NavSnapshot.Snapshot memory s, uint256 idx) = _buildSnapshot();
        // updater fault: offer of the strategy position +50%, bid untouched
        bool tampered;
        for (uint256 i; i < s.positions.length; i++) {
            if (s.positions[i].kind == NavSnapshot.KIND_STRATEGY_SHARES) {
                s.positions[i].valueOffer = (s.positions[i].valueBid * 3) / 2;
                tampered = true;
            }
        }
        assertTrue(tampered);
        _advance(1);
        _commit(s, idx);
        ITickAccountant.Tick memory q = accountant.getTick(s.tickId);
        assertEq(uint8(q.status), uint8(ITickAccountant.TickStatus.Quarantined), "spread bound tripped");
        assertEq(q.flags & 1, 0, "bid did not move down: no deposit-blocking flag");

        // ADMIN, without the Timelock, may still ratify (the bid is not above the last
        // accepted one) so exits keep settling — but on `ebe0cac` deposit clearing then
        // minted at the +50% offer and bob's 100k was worth ~80k. Fixed: an ADMIN-speed
        // ratification of a Tick whose offer breaks `maxSpread` carries the
        // deposit-blocking flag, so deposits wait for an honest Tick.
        vm.prank(admin);
        accountant.ratifyTick(s.tickId);
        assertTrue(accountant.getTick(s.tickId).flags & 1 != 0, "deposit-blocking flag set");

        _advance(1);
        vm.expectRevert(IEpochVault.TickNotUsable.selector);
        vault.clearDeposits();

        // the next honest Tick clears the deposit at a fair offer
        _advance(5 minutes);
        _tick();
        vault.clearDeposits();
        uint256 bobShares = vault.claim(bobId);
        (, ITickAccountant.Tick memory r) = accountant.latestAccepted();
        assertApproxEqRel((bobShares * r.rateBid) / WAD, 100_000 * ONE, 1e15, "bob's 100k is worth ~100k");
    }

    /*//////////////////////////////////////////////////////////////
       HUB-3  Forward pricing is not enforced on-chain
    //////////////////////////////////////////////////////////////*/

    /// @dev `_usableTick` tests `tick.referenceTime >= cutoff`, but `referenceTime`
    ///      is updater-supplied and is not bound to the hub block the snapshot is
    ///      verified against. A snapshot of a hub block BEFORE the cutoff, labelled
    ///      with a time after it, is accepted and clears the epoch.
    function testHUB3_PreCutoffStateClearsTheEpoch() public {
        _seedSystem(1_000_000 * ONE, 500_000 * ONE);
        uint256 bobId = _requestDeposit(bob, 10_000 * ONE);
        uint64 epochId = vault.currentEpoch();
        _advance(60);

        // hub state captured at block B0, before the cutoff
        (NavSnapshot.Snapshot memory s, uint256 idx) = _buildSnapshot();
        uint64 b0 = uint64(block.number);

        // ~1 hour and 100 blocks later the epoch is closed (cutoff)
        vm.warp(block.timestamp + 1 hours);
        vm.roll(block.number + 100);
        vault.closeEpoch();
        uint64 cutoff = vault.getEpoch(epochId).closedAt;
        uint256 closeBlock = block.number;

        // the pre-cutoff snapshot is relabelled with a post-cutoff time
        s.referenceTime = cutoff;
        _advance(1);
        _commit(s, idx);
        ITickAccountant.Tick memory t = accountant.getTick(s.tickId);
        assertEq(uint8(t.status), uint8(ITickAccountant.TickStatus.Accepted));
        assertEq(t.hubBlock, b0);
        assertLt(t.hubBlock, closeBlock, "hub state predates the cutoff");

        vault.clearDeposits();
        IEpochVault.Epoch memory e = vault.getEpoch(epochId);
        assertTrue(e.depositsCleared, "epoch cleared at a pre-cutoff state");
        assertEq(e.depositTickId, s.tickId);
        assertGt(vault.claim(bobId), 0);
    }

    /*//////////////////////////////////////////////////////////////
       HUB-4  Epoch deposit capacity can be squatted for free
    //////////////////////////////////////////////////////////////*/

    /// @dev `maxEpochDeposits` is consumed by a request and released by `cancel`,
    ///      which is free and also allowed after the cutoff. A griefer fills the
    ///      cap at the start of every epoch and cancels after the cutoff: honest
    ///      deposits are refused, the griefer loses nothing but gas.
    function testHUB4_DepositCapSquattingWithFreeCancel() public {
        _seedSystem(1_000_000 * ONE, 0);
        IEpochVault.Limits memory l = _defaultLimits();
        l.maxEpochDeposits = uint128(500 * ONE); // stand profile value
        vault.setLimits(l);

        for (uint256 round; round < 3; round++) {
            uint256 gid = _requestDeposit(attacker, 500 * ONE);

            usdc.mint(bob, 10 * ONE);
            vm.startPrank(bob);
            usdc.approve(address(vault), 10 * ONE);
            vm.expectRevert(IEpochVault.LimitExceeded.selector);
            vault.requestDeposit(10 * ONE, bob);
            vm.stopPrank();

            _advance(1 hours);
            _tick();
            vault.closeEpoch();
            vm.prank(attacker);
            vault.cancel(gid); // after the cutoff: still free
        }
        assertEq(usdc.balanceOf(attacker), 1_500 * ONE, "griefer refunded in full every round");
    }

    /*//////////////////////////////////////////////////////////////
       HUB-5  Hub-chain entries of the snapshot are not verified
    //////////////////////////////////////////////////////////////*/

    /// @dev The hub agent's `_sent`/`_received` records are on the same chain as
    ///      the accountant, yet a snapshot may (a) list a spoke->hub transfer that
    ///      the hub agent already received (its value is in hub idle) as still in
    ///      flight, and (b) invent a hub-originated transfer the hub agent never
    ///      sent. Both are accepted inside the up bucket.
    function testHUB5_HubSideInFlightIsNotCrossChecked() public {
        _seedSystem(1_000_000 * ONE, 0);
        vm.prank(executor);
        vault.pushToAgent(100_000 * ONE);
        (, uint256 i1) = _bridgeHubToSpoke(100_000 * ONE, 100_000 * ONE);
        _deliverToSpoke(i1);
        (bytes32 back, uint256 i2) = _bridgeSpokeToHub(2_000 * ONE, 2_000 * ONE);
        _deliverToHub(i2);
        assertGt(hubAgent.getReceived(back).receivedAt, 0, "already received on the hub");
        _advance(60);

        (NavSnapshot.Snapshot memory s, uint256 idx) = _buildSnapshot();
        assertEq(s.inFlight.length, 0, "honest snapshot: nothing in flight");
        bytes32 phantom = keccak256("never sent");
        assertEq(hubAgent.getSent(phantom).sentAt, 0, "hub agent never sent it");

        NavSnapshot.InFlight[] memory f = new NavSnapshot.InFlight[](2);
        NavSnapshot.InFlight memory dup = NavSnapshot.InFlight({
            transferId: back,
            srcChainId: SPOKE,
            dstChainId: HUB,
            sentAt: uint64(block.timestamp - 30),
            amountSent: 2_000 * ONE,
            minReceive: 2_000 * ONE,
            writtenDown: 0
        });
        NavSnapshot.InFlight memory fake = NavSnapshot.InFlight({
            transferId: phantom,
            srcChainId: HUB,
            dstChainId: SPOKE,
            sentAt: uint64(block.timestamp - 30),
            amountSent: 2_000 * ONE,
            minReceive: 2_000 * ONE,
            writtenDown: 0
        });
        (f[0], f[1]) = uint256(back) < uint256(phantom) ? (dup, fake) : (fake, dup);
        s.inFlight = f;
        _advance(1);
        _commit(s, idx);

        ITickAccountant.Tick memory t = accountant.getTick(s.tickId);
        assertEq(uint8(t.status), uint8(ITickAccountant.TickStatus.Accepted), "phantom 4k (0.4%) accepted");
        assertGt(t.rateBid, (WAD * 10_035) / 10_000, "rate inflated by the phantom value");
    }

    /*//////////////////////////////////////////////////////////////
       HUB-6  minTicks counts quarantined Tick ids
    //////////////////////////////////////////////////////////////*/

    /// @dev `closeEpoch` measures `lastAcceptedTickId - openTickId`, i.e. a
    ///      distance in Tick ids, which also counts quarantined Ticks.
    function testHUB6_MinTicksCountsQuarantinedIds() public {
        _seedSystem(1_000_000 * ONE, 500_000 * ONE);
        IEpochVault.EpochConfig memory ec = _defaultEpochConfig();
        ec.minTicks = 3;
        vault.setEpochConfig(ec);
        uint64 epochId = vault.currentEpoch();
        uint64 open = vault.getEpoch(epochId).openTickId;
        // `_cycle` already committed one accepted Tick after this epoch opened
        assertEq(accountant.lastAcceptedTickId() - open, 1);

        _advance(1 hours);
        // one quarantined Tick...
        (NavSnapshot.Snapshot memory s, uint256 idx) = _buildSnapshot();
        for (uint256 i; i < s.positions.length; i++) {
            s.positions[i].valueBid += s.positions[i].valueBid / 50;
            s.positions[i].valueOffer = s.positions[i].valueBid;
        }
        _advance(1);
        _commit(s, idx);
        assertEq(uint8(accountant.getTick(s.tickId).status), uint8(ITickAccountant.TickStatus.Quarantined));
        // ...then a single accepted one
        _advance(60);
        _tick();
        // two accepted Ticks since open, but an id distance of three
        assertEq(accountant.lastAcceptedTickId() - open, 3, "distance counts the quarantined id");
        vault.closeEpoch(); // closes with 2 accepted Ticks although minTicks = 3
        assertEq(vault.currentEpoch(), epochId + 1);
    }

    /*//////////////////////////////////////////////////////////////
       HUB-7  Donation griefing (T22) - cost quantified
    //////////////////////////////////////////////////////////////*/

    /// @dev A donation just above the up-bucket capacity (0.5% of NAV) to the
    ///      hub strategy (whose totalAssets counts idle balance) quarantines every
    ///      later Tick, freezing clearing and instant exits until a Timelock
    ///      ratification. Splitting the donation with co-holders of the strategy
    ///      does not make it cheaper: the agent's gain always equals its cost.
    function testHUB7_DonationFreezesSettlementUntilTimelockRatifies() public {
        _seedSystem(1_000_000 * ONE, 500_000 * ONE);
        _advance(60);
        _tick();
        uint256 donation = 5_100 * ONE; // 0.51% of NAV
        usdc.mint(attacker, donation);
        vm.prank(attacker);
        usdc.transfer(address(hubStrategy), donation);

        for (uint256 k; k < 3; k++) {
            _advance(10 minutes);
            uint64 id = _tick();
            assertEq(uint8(accountant.getTick(id).status), uint8(ITickAccountant.TickStatus.Quarantined));
            assertTrue(accountant.frozen());
        }
        vm.prank(alice);
        vm.expectRevert(IEpochVault.TickNotUsable.selector);
        vault.instantRedeem(1_000 * ONE, alice, alice, 0);

        uint64 last = accountant.lastTickId();
        vm.prank(admin);
        vm.expectRevert(); // upward: Timelock only
        accountant.ratifyTick(last);
        assertTrue(accountant.frozen(), "frozen until the Timelock acts (24 h in production)");
        emit log_named_decimal_uint("attacker cost (USDC)", donation, 6);
    }

    /*//////////////////////////////////////////////////////////////
       HUB-8  The hub can send to a chain the accountant does not track
    //////////////////////////////////////////////////////////////*/

    /// @dev `chainSendAllowed(dst)` does not require `dst` to be in the
    ///      accountant's chain set. After a chain is dropped from the set while a
    ///      route to it stays enabled, the hub agent can still bridge there; the
    ///      resulting in-flight entry can never be committed (`UnknownChain`), so
    ///      the snapshot must either fail or omit the value (a false loss).
    function testHUB8_Fixed_SendToUntrackedChainIsRefused() public {
        _seedSystem(1_000_000 * ONE, 0);
        uint64[] memory hubOnly = new uint64[](1);
        hubOnly[0] = HUB;
        accountant.setChains(hubOnly);
        _advance(60);
        _tickHubOnly(new NavSnapshot.InFlight[](0));
        // On `ebe0cac` this was still true: the hub sent 50k to the dropped chain, an
        // honest snapshot listing it reverted UnknownChain, and omitting it booked a
        // false 5% loss that quarantined settlement. Fixed: sends to an untracked
        // chain are refused.
        assertFalse(accountant.chainSendAllowed(SPOKE), "untracked destination refused");

        vm.prank(executor);
        vault.pushToAgent(50_000 * ONE);
        vm.prank(executor);
        vm.expectRevert(ChainAgent.SendsHalted.selector);
        hubAgent.bridgeOut(ROUTE_TO_SPOKE, 50_000 * ONE, 50_000 * ONE, keccak256("rebalance"));
    }

    /*//////////////////////////////////////////////////////////////
                               HELPERS
    //////////////////////////////////////////////////////////////*/

    function _hubOnlySnapshot(NavSnapshot.InFlight[] memory f)
        internal
        returns (NavSnapshot.Snapshot memory s, uint256 cpIndex)
    {
        s.version = NavSnapshot.VERSION;
        s.tickId = accountant.lastTickId() + 1;
        s.referenceTime = uint64(block.timestamp);
        bytes32 hubHash = keccak256(abi.encode("block", block.number));
        vm.setBlockhash(block.number, hubHash);
        s.chains = new NavSnapshot.ChainRef[](1);
        s.chains[0] = NavSnapshot.ChainRef(HUB, uint64(block.number), hubHash);
        s.positions = _agentPositions(hubAgent, HUB);
        s.inFlight = f;
        cpIndex = vault.checkpointCount() - 1;
        IEpochVaultAccounting.Checkpoint memory cp = vault.checkpointAt(cpIndex);
        s.hubCash = cp.cash;
        s.pendingDeposits = cp.pendingDeposits;
        s.liabilities = cp.liabilities;
        s.totalShares = cp.totalSupply;
    }

    function _tickHubOnly(NavSnapshot.InFlight[] memory f) internal returns (uint64) {
        (NavSnapshot.Snapshot memory s, uint256 idx) = _hubOnlySnapshot(f);
        _advance(1);
        _commit(s, idx);
        return s.tickId;
    }
}
