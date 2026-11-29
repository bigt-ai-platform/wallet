// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title BigtAiToken
 * @notice ERC-20 representation of BIG on Ethereum, minted only by the
 *         federated bridge's HSM/MPC minter.
 *
 * Built on OpenZeppelin's audited ERC20 + AccessControl (vendored under
 * `lib/openzeppelin-contracts`, v5.0.2) instead of a hand-rolled token: the
 * supply/allowance/role math is the standard implementation and this contract
 * only adds the bridge policy.
 *
 * Deliberately small (no proxy, no owner drain, no upgradeability): the supply
 * and the cap are immutable at deployment, and the only privileged action is
 * `mint`, restricted to `MINTER_ROLE` and bounded by the cap. Moving a holder's
 * balance requires their own signature, exactly like any ERC-20.
 *
 * 6 decimals matches native BIG (`NetworkParameters.BIGT_AI_DECIMAL = 6`), so
 * the bridge is 1:1 in raw smallest units and never has to convert scales.
 */
contract BigtAiToken is ERC20, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");

    /// @notice Maximum total supply, fixed at deployment.
    uint256 public immutable cap;

    /// @dev Kept so a caller that sends the zero spender address (a common
    ///      copy/paste mistake) fails loudly instead of "succeeding" with an
    ///      allowance nobody can ever spend.
    error ZeroAddress();
    error CapExceeded(uint256 requested, uint256 remaining);

    constructor(address admin, address minter, uint256 cap_) ERC20("Bigt-Ai", "BIG") {
        if (admin == address(0) || minter == address(0)) revert ZeroAddress();
        if (cap_ == 0) revert CapExceeded(1, 0);
        cap = cap_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MINTER_ROLE, minter);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Mint new supply to `to`. Only the bridge minter, never above cap.
    function mint(address to, uint256 value) external onlyRole(MINTER_ROLE) {
        uint256 remaining = cap - totalSupply();
        if (value > remaining) revert CapExceeded(value, remaining);
        _mint(to, value);
    }

    /// @dev OpenZeppelin's ERC20 accepts a zero spender; reject it here because
    ///      a zero-spender approval is unspendable and usually a mistake.
    function approve(address spender, uint256 value) public override returns (bool) {
        if (spender == address(0)) revert ZeroAddress();
        return super.approve(spender, value);
    }
}
