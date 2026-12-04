// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/**
 * @title TronTUSDT
 * @notice TRC20 mirror of the vault shares the EVM connector holds for TRON
 *         users. One token is one vault share, so its value in dollars follows
 *         the vault share price; it is not a stablecoin.
 * @dev Only the gateway that deployed the token can change the supply: it
 *      mints when the connector acknowledges a deposit and burns the caller's
 *      own tokens when they request a redemption.
 */
contract TronTUSDT is ERC20 {
    error Unauthorized();

    address public immutable gateway;
    uint8 private immutable _tokenDecimals;

    modifier onlyGateway() {
        if (msg.sender != gateway) revert Unauthorized();
        _;
    }

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        gateway = msg.sender;
        _tokenDecimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _tokenDecimals;
    }

    function mint(address receiver, uint256 shares) external onlyGateway {
        _mint(receiver, shares);
    }

    /// @dev The gateway only ever passes the account that is calling it.
    function burnFrom(address account, uint256 shares) external onlyGateway {
        _burn(account, shares);
    }
}
