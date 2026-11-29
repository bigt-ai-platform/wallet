// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BigtAiToken} from "../src/BigtAiToken.sol";

interface Vm {
    function envAddress(string calldata name) external returns (address);
    function envUint(string calldata name) external returns (uint256);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/**
 * @notice Deploys BIG.eth with an operator-provided admin and bridge minter.
 *
 * Environment:
 *   BIG_ADMIN   multisig/Safe that owns role rotation (mainnet: a Safe)
 *   BIG_MINTER  HSM/MPC address granted MINTER_ROLE
 *   BIG_CAP     required raw cap; recommended 10^17 (100 billion BIG at 6 decimals).
 *               There is no implicit default: an operator must choose the cap.
 *
 * Usage:
 *   BIG_ADMIN=0x… BIG_MINTER=0x… forge script script/Deploy.s.sol \
 *     --rpc-url "$SEPOLIA_RPC_URL" --private-key "$DEPLOYER_KEY" --broadcast
 *
 * Never commit a private key. For mainnet, deploy from a Safe transaction (or a
 * hardware wallet) and verify the source before granting the minter role.
 */
contract Deploy {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (BigtAiToken token) {
        address admin = vm.envAddress("BIG_ADMIN");
        address minter = vm.envAddress("BIG_MINTER");
        uint256 cap = vm.envUint("BIG_CAP");
        vm.startBroadcast();
        token = new BigtAiToken(admin, minter, cap);
        vm.stopBroadcast();
    }
}
