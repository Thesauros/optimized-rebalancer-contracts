// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IBridgeAdapter} from "../interfaces/IBridgeAdapter.sol";

interface ITokenMessengerV2 {
    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external;

    /// @notice Circle's own registry of the TokenMessenger on each remote domain.
    function remoteTokenMessengers(uint32 domain) external view returns (bytes32);

    function localMinter() external view returns (address);
}

interface ITokenMinterV2 {
    function getLocalToken(uint32 remoteDomain, bytes32 remoteToken) external view returns (address);
}

interface IMessageTransmitterV2 {
    function receiveMessage(bytes calldata message, bytes calldata attestation) external returns (bool);

    function localDomain() external view returns (uint32);
}

/**
 * @title CctpV2Adapter
 * @notice Circle CCTP V2 transport for one ChainAgent (USDC burn/mint).
 *
 * @dev Send: burns via `depositForBurnWithHook` with
 *        mintRecipient     = destination agent (from the agent's fixed route),
 *        destinationCaller = the peer adapter on the destination domain,
 *        hookData          = abi.encode(transferId, source agent).
 *      Receive: only the agent may call `finalize`; only this adapter may call
 *      `receiveMessage` for messages addressed to it (CCTP enforces
 *      destinationCaller), so no mint can reach the agent unrecorded. The burn's
 *      messageSender must be the registered peer adapter of the source domain,
 *      which authenticates the hookData.
 *
 *      Byte offsets were checked against circlefin/evm-cctp-contracts
 *      (`src/messages/v2/MessageV2.sol`, `BurnMessageV2.sol`, `BurnMessage.sol`,
 *      commit a92a2b4): header 148 bytes; burn body mintRecipient at byte 36,
 *      messageSender at byte 100, hookData at byte 228.
 *
 *      AUDIT-C01: the body fields are only authentic if the message is a real
 *      TokenMessengerV2 burn. `MessageTransmitterV2.sendMessage` is permissionless
 *      and Circle attests every message it emits, so a body that merely LOOKS like
 *      a burn from the peer adapter can be shipped by anyone, with any transferId,
 *      to an attacker-chosen `recipient` that drips 1 wei into the agent. `finalize`
 *      therefore binds the header too: `sender` must be Circle's TokenMessenger of
 *      the source domain (read from TokenMessengerV2's own registry), `recipient`
 *      the local TokenMessenger (the only handler that mints), `destinationCaller`
 *      this adapter, and the burn token must map to `asset` in Circle's minter.
 */
contract CctpV2Adapter is IBridgeAdapter {
    using SafeERC20 for IERC20;

    uint256 internal constant HEADER_LENGTH = 148;
    uint256 internal constant VERSION_INDEX = 0;
    uint256 internal constant SOURCE_DOMAIN_INDEX = 4;
    uint256 internal constant DESTINATION_DOMAIN_INDEX = 8;
    uint256 internal constant SENDER_INDEX = 44;
    uint256 internal constant RECIPIENT_INDEX = 76;
    uint256 internal constant DESTINATION_CALLER_INDEX = 108;
    uint32 internal constant MESSAGE_VERSION = 1;
    uint32 internal constant BURN_MESSAGE_VERSION = 1;
    uint256 internal constant BODY_BURN_TOKEN_INDEX = 4;
    uint256 internal constant BODY_MINT_RECIPIENT_INDEX = 36;
    uint256 internal constant BODY_AMOUNT_INDEX = 68;
    uint256 internal constant BODY_MAX_FEE_INDEX = 132;
    uint256 internal constant BODY_MESSAGE_SENDER_INDEX = 100;
    uint256 internal constant BODY_HOOK_DATA_INDEX = 228;
    uint256 internal constant HOOK_DATA_LENGTH = 64;

    error Unauthorized();
    error InvalidConfig();
    error UnknownRemote();
    error InvalidMessage();
    error ReceiveFailed();
    error NativeFeeNotAccepted();
    /// @param holder the chain the domain is already mapped to
    error DomainAlreadyMapped(uint64 holder, uint32 domain);

    event RemoteSet(uint64 indexed chainId, uint32 domain, address remoteAdapter);
    /// @param stale the domain this chain was previously reachable under, now unmapped
    event RemoteDomainCleared(uint64 indexed chainId, uint32 stale);
    event GovernanceTransferred(address indexed previous, address indexed next);
    event Sent(bytes32 indexed transferId, uint32 indexed destinationDomain, address dstAgent, uint256 amount, uint256 maxFee);

    struct Remote {
        uint32 domain;
        address adapter;
        bool set;
    }

    address public immutable override asset;
    address public immutable agent;
    /// @notice Configures remotes. The deployer during setup, then the Timelock.
    address public governance;
    ITokenMessengerV2 public immutable tokenMessenger;
    IMessageTransmitterV2 public immutable messageTransmitter;
    uint32 public immutable minFinalityThreshold;

    mapping(uint64 chainId => Remote) public remotes;
    mapping(uint32 domain => uint64 chainId) public chainIdOfDomain;

    constructor(
        address asset_,
        address agent_,
        address governance_,
        address tokenMessenger_,
        address messageTransmitter_,
        uint32 minFinalityThreshold_
    ) {
        if (
            asset_ == address(0) ||
            agent_ == address(0) ||
            governance_ == address(0) ||
            tokenMessenger_.code.length == 0 ||
            messageTransmitter_.code.length == 0
        ) revert InvalidConfig();
        asset = asset_;
        agent = agent_;
        governance = governance_;
        tokenMessenger = ITokenMessengerV2(tokenMessenger_);
        messageTransmitter = IMessageTransmitterV2(messageTransmitter_);
        minFinalityThreshold = minFinalityThreshold_;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert Unauthorized();
        _;
    }

    /// @notice Hands governance to a contract (the Timelock) after setup.
    function transferGovernance(address next) external {
        if (msg.sender != governance) revert Unauthorized();
        if (next.code.length == 0) revert InvalidConfig();
        emit GovernanceTransferred(governance, next);
        governance = next;
    }

    /// @notice Registers the CCTP domain and peer adapter for a chain. Governance
    ///         (Timelock) only; a changed peer should come with a new route id.
    /// @dev `finalize` resolves a source chain solely through `chainIdOfDomain`, so two
    ///      chains claiming one domain would misattribute every burn from that domain to
    ///      whichever chain was registered last. Re-registering a chain under a new domain
    ///      clears the old mapping: leaving it behind would keep resolving the stale domain
    ///      to this chain, which only fails late on the `r.domain != sourceDomain` check.
    function setRemote(uint64 chainId, uint32 domain, address remoteAdapter) external {
        if (msg.sender != governance) revert Unauthorized();
        if (chainId == 0 || chainId == block.chainid || remoteAdapter == address(0)) {
            revert InvalidConfig();
        }
        uint64 holder = chainIdOfDomain[domain];
        if (holder != 0 && holder != chainId) revert DomainAlreadyMapped(holder, domain);

        Remote memory previous = remotes[chainId];
        if (previous.set && previous.domain != domain && chainIdOfDomain[previous.domain] == chainId) {
            delete chainIdOfDomain[previous.domain];
            emit RemoteDomainCleared(chainId, previous.domain);
        }

        remotes[chainId] = Remote(domain, remoteAdapter, true);
        chainIdOfDomain[domain] = chainId;
        emit RemoteSet(chainId, domain, remoteAdapter);
    }

    /// @inheritdoc IBridgeAdapter
    function send(
        bytes32 transferId,
        uint256 amount,
        uint64 dstChainId,
        address dstAgent,
        uint256 minReceive
    ) external payable onlyAgent {
        // CCTP charges its fee in the burned token; native value would be stranded here
        if (msg.value != 0) revert NativeFeeNotAccepted();
        Remote memory r = remotes[dstChainId];
        if (!r.set) revert UnknownRemote();

        IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
        IERC20(asset).forceApprove(address(tokenMessenger), amount);
        uint256 maxFee = amount - minReceive;
        tokenMessenger.depositForBurnWithHook(
            amount,
            r.domain,
            _toBytes32(dstAgent),
            asset,
            _toBytes32(r.adapter),
            maxFee,
            minFinalityThreshold,
            abi.encode(transferId, msg.sender)
        );
        IERC20(asset).forceApprove(address(tokenMessenger), 0);
        emit Sent(transferId, r.domain, dstAgent, amount, maxFee);
    }

    /**
     * @inheritdoc IBridgeAdapter
     * @param payload abi.encode(bytes message, bytes attestation)
     */
    function finalize(
        bytes calldata payload
    ) external onlyAgent returns (bytes32 transferId, uint64 srcChainId, address srcAgent) {
        (bytes memory message, bytes memory attestation) = abi.decode(payload, (bytes, bytes));
        uint256 minMint;
        (transferId, srcChainId, srcAgent, minMint) = _authenticate(message);

        // Defense in depth for AUDIT-C01: a receipt must be backed by a real mint of at
        // least the authenticated principal net of the authenticated fee cap. A burn mints
        // `amount - feeExecuted` with `feeExecuted <= maxFee`; anything smaller means the
        // tokens did not come from this burn (e.g. a donation inside a handler callback).
        uint256 before = IERC20(asset).balanceOf(agent);
        if (!messageTransmitter.receiveMessage(message, attestation)) revert ReceiveFailed();
        if (IERC20(asset).balanceOf(agent) - before < minMint) revert InvalidMessage();
    }

    /// @dev Every application binding, checked before the mint boundary is called.
    function _authenticate(
        bytes memory message
    ) internal view returns (bytes32 transferId, uint64 srcChainId, address srcAgent, uint256 minMint) {
        if (message.length != HEADER_LENGTH + BODY_HOOK_DATA_INDEX + HOOK_DATA_LENGTH) {
            revert InvalidMessage();
        }

        uint32 sourceDomain = uint32(bytes4(_word(message, SOURCE_DOMAIN_INDEX)));
        srcChainId = chainIdOfDomain[sourceDomain];
        Remote memory r = remotes[srcChainId];
        if (srcChainId == 0 || !r.set || r.domain != sourceDomain) revert UnknownRemote();

        _checkBurnHeader(message, sourceDomain);

        address mintRecipient = _addr(_word(message, HEADER_LENGTH + BODY_MINT_RECIPIENT_INDEX));
        address messageSender = _addr(_word(message, HEADER_LENGTH + BODY_MESSAGE_SENDER_INDEX));
        if (mintRecipient != agent || messageSender != r.adapter) revert InvalidMessage();

        transferId = _word(message, HEADER_LENGTH + BODY_HOOK_DATA_INDEX);
        srcAgent = _addr(_word(message, HEADER_LENGTH + BODY_HOOK_DATA_INDEX + 32));
        minMint =
            uint256(_word(message, HEADER_LENGTH + BODY_AMOUNT_INDEX)) -
            uint256(_word(message, HEADER_LENGTH + BODY_MAX_FEE_INDEX));
    }

    /// @dev AUDIT-C01: proves the body was produced by Circle's TokenMessengerV2 (and is
    ///      handled by it here) before any body field is trusted. See contract NatSpec.
    function _checkBurnHeader(bytes memory message, uint32 sourceDomain) internal view {
        bytes32 remoteMessenger = tokenMessenger.remoteTokenMessengers(sourceDomain);
        if (
            uint32(bytes4(_word(message, VERSION_INDEX))) != MESSAGE_VERSION ||
            uint32(bytes4(_word(message, DESTINATION_DOMAIN_INDEX))) != messageTransmitter.localDomain() ||
            remoteMessenger == bytes32(0) ||
            _word(message, SENDER_INDEX) != remoteMessenger ||
            _word(message, RECIPIENT_INDEX) != _toBytes32(address(tokenMessenger)) ||
            _word(message, DESTINATION_CALLER_INDEX) != _toBytes32(address(this)) ||
            uint32(bytes4(_word(message, HEADER_LENGTH))) != BURN_MESSAGE_VERSION ||
            ITokenMinterV2(tokenMessenger.localMinter()).getLocalToken(
                sourceDomain,
                _word(message, HEADER_LENGTH + BODY_BURN_TOKEN_INDEX)
            ) != asset
        ) revert InvalidMessage();
    }

    function _word(bytes memory b, uint256 offset) internal pure returns (bytes32 w) {
        if (offset + 32 > b.length) revert InvalidMessage();
        assembly {
            w := mload(add(add(b, 32), offset))
        }
    }

    function _addr(bytes32 w) internal pure returns (address) {
        if (uint256(w) >> 160 != 0) revert InvalidMessage();
        return address(uint160(uint256(w)));
    }

    function _toBytes32(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }
}
