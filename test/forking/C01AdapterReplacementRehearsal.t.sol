// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ChainAgent} from "../../contracts/crosschain/ChainAgent.sol";
import {CctpV2Adapter} from "../../contracts/crosschain/bridges/CctpV2Adapter.sol";
import {ITickAccountant} from "../../contracts/tick/interfaces/ITickAccountant.sol";

interface IMessageTransmitterV2Rehearsal {
    function sendMessage(
        uint32 destinationDomain,
        bytes32 recipient,
        bytes32 destinationCaller,
        uint32 minFinalityThreshold,
        bytes calldata messageBody
    ) external;

    function attesterManager() external view returns (address);

    function enableAttester(address attester) external;

    function setSignatureThreshold(uint256 threshold) external;
}

/// @notice Attacker-owned CCTP handler: accepts any generic message and drips 1 wei to the victim agent.
contract ForgedRecipientRehearsal {
    IERC20 internal immutable usdc;
    address internal immutable victim;

    constructor(IERC20 usdc_, address victim_) {
        usdc = usdc_;
        victim = victim_;
    }

    function handleReceiveFinalizedMessage(uint32, bytes32, uint32, bytes calldata) external returns (bool) {
        usdc.transfer(victim, 1);
        return true;
    }

    function handleReceiveUnfinalizedMessage(uint32, bytes32, uint32, bytes calldata) external returns (bool) {
        usdc.transfer(victim, 1);
        return true;
    }
}

/**
 * @title C-01 adapter replacement: post-execution proof on rehearsed forks
 * @notice Runs against three anvil forks (Base, Arbitrum, Ethereum) on which
 *         `scripts/rehearse-c01-adapter-replacement.ts` has executed the unsigned plan of
 *         `scripts/prepare-c01-adapter-replacement.ts` as the impersonated owners, Timelock
 *         delay included. It proves on that upgraded state:
 *         - honest hub -> spoke and spoke -> hub transfers through real CCTP are delivered
 *           over the v2 routes and the new adapters (both spokes);
 *         - the forged message of `test/audit/CctpForgedMessage.t.sol`, aimed at the new
 *           adapter at its deployed address, is rejected (`InvalidMessage`);
 *         - the old adapter can no longer book a receipt (`UnknownAdapter`) and the v1 routes
 *           no longer send (`RouteDisabled`);
 *         - spokes no longer trust each other (CFG-9), at agent and new-adapter level.
 *         Circle's attestation cannot be produced in a test: the attester set of the real
 *         destination MessageTransmitterV2 is replaced by a test key, as in the PoC.
 *         Skipped unless C01_FORK_BASE / C01_FORK_ARBITRUM / C01_FORK_ETHEREUM and the
 *         C01_NEW_ADAPTER_* addresses are set (the rehearsal script sets them).
 */
contract C01AdapterReplacementRehearsalTest is Test {
    address internal constant MT = 0x81D40F21F12A8F0E3252Bccb954D722d4c464B64;
    address internal constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant USDC_ARB = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address internal constant USDC_ETH = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant HUB_AGENT = 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83;
    address internal constant HUB_ACCOUNTANT = 0xB45819B6844708915c5d7936A847186A6a078b27;
    address internal constant ARB_AGENT = 0x10DaB1A9BB794A53849D295fF08768345888Ddd9;
    address internal constant ETH_AGENT = 0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4;
    address internal constant OLD_HUB_ADAPTER = 0x26f9955157CeE02A39B61739abe7A520aB9868ea;
    address internal constant OLD_ARB_ADAPTER = 0x12a6126507012368c8a4523437f7c3422CBFea0f;
    address internal constant OLD_ETH_ADAPTER = 0x658E4caD1DF8B47676D423Ff0a5cBb4D25e6b8D4;
    /// @dev Holds EXECUTOR_ROLE on all three agents in the live stand profile.
    address internal constant EXECUTOR = 0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D;

    uint32 internal constant DOMAIN_ETHEREUM = 0;
    uint32 internal constant DOMAIN_ARBITRUM = 3;
    uint32 internal constant DOMAIN_BASE = 6;
    uint32 internal constant FINALIZED = 2000;
    bytes32 internal constant MESSAGE_SENT = keccak256("MessageSent(bytes)");
    uint256 internal constant ATTESTER_PK = 0xC01A77E57;
    uint256 internal constant AMOUNT = 50e6;

    struct Net {
        uint256 fork;
        uint64 chainId;
        uint32 domain;
        address usdc;
        address agent;
        address oldAdapter;
        address newAdapter;
    }

    Net internal hub;
    Net internal arb;
    Net internal eth;
    address internal attacker = makeAddr("attacker");
    uint256 internal nonceSalt;

    function setUp() public {
        string memory b = vm.envOr("C01_FORK_BASE", string(""));
        string memory a = vm.envOr("C01_FORK_ARBITRUM", string(""));
        string memory e = vm.envOr("C01_FORK_ETHEREUM", string(""));
        if (bytes(b).length == 0 || bytes(a).length == 0 || bytes(e).length == 0) {
            vm.skip(true);
            return;
        }
        hub = Net(vm.createFork(b), 8453, DOMAIN_BASE, USDC_BASE, HUB_AGENT, OLD_HUB_ADAPTER, vm.envAddress("C01_NEW_ADAPTER_BASE"));
        arb = Net(vm.createFork(a), 42161, DOMAIN_ARBITRUM, USDC_ARB, ARB_AGENT, OLD_ARB_ADAPTER, vm.envAddress("C01_NEW_ADAPTER_ARBITRUM"));
        eth = Net(vm.createFork(e), 1, DOMAIN_ETHEREUM, USDC_ETH, ETH_AGENT, OLD_ETH_ADAPTER, vm.envAddress("C01_NEW_ADAPTER_ETHEREUM"));
    }

    /*//////////////////////////////////////////////////////////////
                                 TESTS
    //////////////////////////////////////////////////////////////*/

    function testHonestRoundTripHubArbitrum() public {
        _deliver(hub, arb);
        _deliver(arb, hub);
    }

    function testHonestRoundTripHubEthereum() public {
        _deliver(hub, eth);
        _deliver(eth, hub);
    }

    /// @notice The C-01 forgery, aimed at the NEW adapters at their deployed addresses, is rejected.
    function testForgedMessageRejectedByNewAdapters() public {
        _assertForgeryRejected(hub, arb, arb.newAdapter, hub.newAdapter, CctpV2Adapter.InvalidMessage.selector);
        _assertForgeryRejected(hub, eth, eth.newAdapter, hub.newAdapter, CctpV2Adapter.InvalidMessage.selector);
        _assertForgeryRejected(arb, hub, hub.newAdapter, arb.newAdapter, CctpV2Adapter.InvalidMessage.selector);
        _assertForgeryRejected(eth, hub, hub.newAdapter, eth.newAdapter, CctpV2Adapter.InvalidMessage.selector);
    }

    /// @notice The OLD adapters can no longer book a receipt, even for the forgery they would accept.
    function testOldAdaptersRejected() public {
        _assertForgeryRejected(hub, arb, arb.oldAdapter, hub.oldAdapter, ChainAgent.UnknownAdapter.selector);
        _assertForgeryRejected(hub, eth, eth.oldAdapter, hub.oldAdapter, ChainAgent.UnknownAdapter.selector);
        _assertForgeryRejected(arb, hub, hub.oldAdapter, arb.oldAdapter, ChainAgent.UnknownAdapter.selector);
        _assertForgeryRejected(eth, hub, hub.oldAdapter, eth.oldAdapter, ChainAgent.UnknownAdapter.selector);
    }

    function testV1RoutesNoLongerSend() public {
        _assertV1Closed(hub, arb);
        _assertV1Closed(hub, eth);
        _assertV1Closed(arb, hub);
        _assertV1Closed(eth, hub);
    }

    /// @notice CFG-9 (owner decision D2): spokes trust neither each other's agent nor adapter.
    function testSpokePeersRemoved() public {
        vm.selectFork(arb.fork);
        assertFalse(ChainAgent(ARB_AGENT).isPeer(1, ETH_AGENT), "Arbitrum no longer trusts Ethereum");
        assertTrue(ChainAgent(ARB_AGENT).isPeer(8453, HUB_AGENT), "Arbitrum still trusts the hub");
        (, , bool set) = CctpV2Adapter(arb.newAdapter).remotes(1);
        assertFalse(set, "new Arbitrum adapter has no Ethereum remote");
        vm.selectFork(eth.fork);
        assertFalse(ChainAgent(ETH_AGENT).isPeer(42161, ARB_AGENT), "Ethereum no longer trusts Arbitrum");
        assertTrue(ChainAgent(ETH_AGENT).isPeer(8453, HUB_AGENT), "Ethereum still trusts the hub");
        (, , set) = CctpV2Adapter(eth.newAdapter).remotes(42161);
        assertFalse(set, "new Ethereum adapter has no Arbitrum remote");
        vm.selectFork(hub.fork);
        assertTrue(ChainAgent(HUB_AGENT).isPeer(42161, ARB_AGENT) && ChainAgent(HUB_AGENT).isPeer(1, ETH_AGENT), "hub trusts both spokes");
    }

    /*//////////////////////////////////////////////////////////////
                                HELPERS
    //////////////////////////////////////////////////////////////*/

    /// @dev Real bridgeOut over the v2 route, real CCTP burn, real receiveMessage + mint on the destination.
    function _deliver(Net memory src, Net memory dst) internal {
        vm.selectFork(src.fork);
        if (src.agent == HUB_AGENT) _openHubBreaker();
        deal(src.usdc, src.agent, IERC20(src.usdc).balanceOf(src.agent) + AMOUNT);
        bytes32 route = _routeId(src.chainId, dst.chainId, 2);
        ChainAgent.Route memory r = ChainAgent(src.agent).getRoute(route);
        assertEq(r.adapter, src.newAdapter, "v2 route uses the new adapter");
        assertEq(r.dstAgent, dst.agent, "v2 route destination agent");
        assertTrue(r.enabled, "v2 route enabled");
        vm.recordLogs();
        vm.prank(EXECUTOR);
        bytes32 transferId = ChainAgent(src.agent).bridgeOut(route, AMOUNT, AMOUNT, keccak256("c01-rehearsal"));
        bytes memory message = _messageSent(vm.getRecordedLogs());
        vm.clearMockedCalls();

        vm.selectFork(dst.fork);
        uint256 before = IERC20(dst.usdc).balanceOf(dst.agent);
        (bytes32 id, uint256 amount) = ChainAgent(dst.agent).receiveBridge(dst.newAdapter, _attest(dst, message));
        assertEq(id, transferId, "delivered under the source id");
        assertEq(amount, AMOUNT, "full amount minted");
        assertEq(IERC20(dst.usdc).balanceOf(dst.agent) - before, AMOUNT, "measured mint");
        ChainAgent.Received memory rec = ChainAgent(dst.agent).getReceived(transferId);
        assertEq(rec.srcChainId, src.chainId, "receipt attributed to the source chain");
    }

    /// @dev Emits on `src` (unprivileged) a generic CCTP message whose body is a byte-perfect fake burn
    ///      from `spoofedSender`, to an attacker handler on `dst`, callable only by `victimAdapter`.
    function _assertForgeryRejected(
        Net memory src,
        Net memory dst,
        address victimAdapter,
        address spoofedSender,
        bytes4 expected
    ) internal {
        vm.selectFork(dst.fork);
        vm.prank(attacker);
        ForgedRecipientRehearsal recipient = new ForgedRecipientRehearsal(IERC20(dst.usdc), dst.agent);
        deal(dst.usdc, address(recipient), 10);

        vm.selectFork(src.fork);
        bytes32 victimId = keccak256(abi.encode(uint256(src.chainId), src.agent, uint256(1_000_000)));
        bytes memory body = _forgedBody(src, dst.agent, spoofedSender, victimId);
        vm.recordLogs();
        vm.prank(attacker);
        IMessageTransmitterV2Rehearsal(MT).sendMessage(
            dst.domain,
            bytes32(uint256(uint160(address(recipient)))),
            bytes32(uint256(uint160(victimAdapter))),
            FINALIZED,
            body
        );
        bytes memory forged = _messageSent(vm.getRecordedLogs());

        vm.selectFork(dst.fork);
        bytes memory payload = _attest(dst, forged);
        vm.expectRevert(expected);
        ChainAgent(dst.agent).receiveBridge(victimAdapter, payload);
        assertEq(ChainAgent(dst.agent).getReceived(victimId).receivedAt, 0, "no receipt booked");
    }

    function _forgedBody(Net memory src, address mintRecipient, address spoofedSender, bytes32 transferId)
        internal
        pure
        returns (bytes memory)
    {
        bytes memory head = abi.encodePacked(
            uint32(1), // BurnMessageV2 version
            bytes32(uint256(uint160(src.usdc))), // burnToken
            bytes32(uint256(uint160(mintRecipient))), // mintRecipient
            uint256(100e6), // amount (cosmetic)
            bytes32(uint256(uint160(spoofedSender))) // messageSender (spoofed)
        );
        // maxFee, feeExecuted, expirationBlock, hookData = (transferId, source agent)
        return bytes.concat(head, abi.encode(uint256(0), uint256(0), uint256(0)), abi.encode(transferId, src.agent));
    }

    function _assertV1Closed(Net memory src, Net memory dst) internal {
        vm.selectFork(src.fork);
        bytes32 v1 = _routeId(src.chainId, dst.chainId, 1);
        ChainAgent.Route memory r = ChainAgent(src.agent).getRoute(v1);
        assertEq(r.adapter, src.oldAdapter, "v1 route keeps its endpoints");
        assertFalse(r.enabled, "v1 route disabled");
        assertFalse(ChainAgent(src.agent).isAdapter(src.oldAdapter), "old adapter untrusted");
        assertTrue(ChainAgent(src.agent).isAdapter(src.newAdapter), "new adapter trusted");
        if (src.agent == HUB_AGENT) _openHubBreaker();
        deal(src.usdc, src.agent, IERC20(src.usdc).balanceOf(src.agent) + AMOUNT);
        vm.prank(EXECUTOR);
        vm.expectRevert(ChainAgent.RouteDisabled.selector);
        ChainAgent(src.agent).bridgeOut(v1, AMOUNT, AMOUNT, bytes32(0));
        vm.clearMockedCalls();
    }

    /// @dev The hub accountant gates sends on Tick freshness, irrelevant to the transport under test.
    function _openHubBreaker() internal {
        vm.mockCall(HUB_ACCOUNTANT, abi.encodeWithSelector(ITickAccountant.chainSendAllowed.selector), abi.encode(true));
    }

    /// @dev Plays Circle's attestation service on the destination fork (test attester, threshold 1).
    function _attest(Net memory dst, bytes memory emitted) internal returns (bytes memory payload) {
        vm.selectFork(dst.fork);
        bytes memory message = bytes.concat(emitted);
        _write32(message, 12, keccak256(abi.encode("c01-rehearsal-nonce", ++nonceSalt)));
        _writeU32(message, 144, FINALIZED);
        address signer = vm.addr(ATTESTER_PK);
        address manager = IMessageTransmitterV2Rehearsal(MT).attesterManager();
        vm.startPrank(manager);
        try IMessageTransmitterV2Rehearsal(MT).enableAttester(signer) {} catch {}
        try IMessageTransmitterV2Rehearsal(MT).setSignatureThreshold(1) {} catch {}
        vm.stopPrank();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ATTESTER_PK, keccak256(message));
        payload = abi.encode(message, abi.encodePacked(r, s, v));
    }

    function _routeId(uint64 src, uint64 dst, uint256 version) internal pure returns (bytes32) {
        return keccak256(
            abi.encodePacked("thesauros.route.v", vm.toString(version), ":", vm.toString(uint256(src)), "->", vm.toString(uint256(dst)))
        );
    }

    function _messageSent(Vm.Log[] memory logs) internal pure returns (bytes memory message) {
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == MT && logs[i].topics[0] == MESSAGE_SENT) {
                return abi.decode(logs[i].data, (bytes));
            }
        }
        revert("MessageSent not found");
    }

    function _write32(bytes memory b, uint256 offset, bytes32 w) internal pure {
        assembly {
            mstore(add(add(b, 32), offset), w)
        }
    }

    function _writeU32(bytes memory b, uint256 offset, uint32 x) internal pure {
        for (uint256 i; i < 4; i++) {
            b[offset + i] = bytes1(uint8(x >> (8 * (3 - i))));
        }
    }
}
