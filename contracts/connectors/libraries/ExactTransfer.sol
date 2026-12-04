// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/**
 * @title ExactTransfer
 * @notice Token movements that are verified by the balance of this contract
 *         instead of the token's return value.
 * @dev TRON USDT returns `false` from a successful `transfer` (it returns
 *      `true` from `transferFrom` and `approve`), so a return-value check
 *      either rejects every payout or has to special-case the token. Measuring
 *      the balance works for it, for tokens that return nothing and for
 *      standard tokens alike. A call that reverts still reverts here.
 */
library ExactTransfer {
    error TokenCallFailed(address token);
    error UnexpectedTokenAmount(address token, uint256 expected, uint256 actual);

    /// @dev Pulls `amount` from `from` and requires this contract to have
    ///      received exactly that much, so a fee-on-transfer token is refused.
    function pullExact(IERC20 token, address from, uint256 amount) internal {
        uint256 balanceBefore = token.balanceOf(address(this));
        _call(token, abi.encodeCall(IERC20.transferFrom, (from, address(this), amount)));
        uint256 received = token.balanceOf(address(this)) - balanceBefore;
        if (received != amount) {
            revert UnexpectedTokenAmount(address(token), amount, received);
        }
    }

    /// @dev Sends `amount` to `to` and requires this contract's balance to
    ///      have dropped by exactly that much. The check is on the sender's
    ///      side on purpose: a payout must not start failing if the token one
    ///      day charges the recipient a transfer fee.
    function pushExact(IERC20 token, address to, uint256 amount) internal {
        uint256 balanceBefore = token.balanceOf(address(this));
        _call(token, abi.encodeCall(IERC20.transfer, (to, amount)));
        uint256 balanceAfter = token.balanceOf(address(this));
        uint256 sent = balanceBefore > balanceAfter ? balanceBefore - balanceAfter : 0;
        if (sent != amount) {
            revert UnexpectedTokenAmount(address(token), amount, sent);
        }
    }

    /// @dev An address without code cannot get this far: the `balanceOf`
    ///      read every caller makes first reverts on it.
    function _call(IERC20 token, bytes memory data) private {
        // The return value is ignored deliberately; the callers check balances.
        // slither-disable-next-line low-level-calls
        (bool success, bytes memory returndata) = address(token).call(data);
        if (!success) {
            if (returndata.length == 0) revert TokenCallFailed(address(token));
            assembly ("memory-safe") {
                revert(add(returndata, 0x20), mload(returndata))
            }
        }
    }
}
