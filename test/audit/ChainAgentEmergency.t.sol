// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {TickFixture} from "../tick/TickFixture.sol";
import {ChainAgent} from "../../contracts/crosschain/ChainAgent.sol";
import {IAccessManager} from "../../contracts/interfaces/IAccessManager.sol";

/**
 * @title ChainAgent emergency adapter stop (AUDIT-C01 response lever)
 * @notice `receiveBridge` is permissionless and had no pause, so a transport defect
 *         such as AUDIT-C01 could only be contained through the Timelock delay. The
 *         guardian can now stop an inbound adapter instantly; only the Timelock can
 *         restart it, and a transfer burned towards it in the meantime stays
 *         deliverable afterwards.
 */
contract ChainAgentEmergencyTest is TickFixture {
    function setUp() public override {
        super.setUp();
        _seedSystem(1_000_000 * ONE, 0);
        vm.prank(executor);
        vault.pushToAgent(900_000 * ONE);
        _advance(60);
        _tick();
    }

    function testGuardianStopsInboundAdapterAndTimelockRestartsIt() public {
        (bytes32 id, uint256 idx) = _bridgeHubToSpoke(10_000 * ONE, 10_000 * ONE);

        vm.chainId(SPOKE);
        vm.prank(guardian);
        spokeAgent.disableAdapter(address(spokeAdapter));
        assertFalse(spokeAgent.isAdapter(address(spokeAdapter)));

        // nothing can be booked through the stopped adapter
        vm.expectRevert(ChainAgent.UnknownAdapter.selector);
        spokeAgent.receiveBridge(address(spokeAdapter), abi.encode(idx));

        // the guardian cannot restart it; the Timelock (this test contract) can
        vm.prank(guardian);
        vm.expectRevert(IAccessManager.Unauthorized.selector);
        spokeAgent.setAdapter(address(spokeAdapter), true);
        spokeAgent.setAdapter(address(spokeAdapter), true);

        // the transfer burned while it was stopped is still delivered in full
        (bytes32 got, uint256 amount) = spokeAgent.receiveBridge(address(spokeAdapter), abi.encode(idx));
        vm.chainId(HUB);
        assertEq(got, id);
        assertEq(amount, 10_000 * ONE);
    }

    function testOnlyGuardianOrAdminMayStopAnAdapter() public {
        vm.chainId(SPOKE);
        vm.prank(attacker);
        vm.expectRevert(IAccessManager.Unauthorized.selector);
        spokeAgent.disableAdapter(address(spokeAdapter));
        vm.prank(executor);
        vm.expectRevert(IAccessManager.Unauthorized.selector);
        spokeAgent.disableAdapter(address(spokeAdapter));
        vm.prank(admin);
        spokeAgent.disableAdapter(address(spokeAdapter));
        assertFalse(spokeAgent.isAdapter(address(spokeAdapter)));
        vm.chainId(HUB);
    }
}
