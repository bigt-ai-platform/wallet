// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BigtAiToken} from "../src/BigtAiToken.sol";

interface Vm {
    function prank(address sender) external;
    function startPrank(address sender) external;
    function stopPrank() external;
}

/// @notice Minimal forge tests without a forge-std dependency (the repo ships no
///         Solidity submodules). `require` failures surface as reverts.
contract BigtAiTokenTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    BigtAiToken token;
    address admin = address(uint160(0xA11CE));
    address minter = address(uint160(0xB0B));
    address alice = address(uint160(0xA1));
    address bob = address(uint160(0xB2));
    uint256 constant CAP = 100_000_000 * 1e6; // 100 million BIG, raw 6 dp

    function setUp() public {
        token = new BigtAiToken(admin, minter, CAP);
    }

    function expectRevert(bytes memory callData, address target) internal {
        (bool ok,) = target.call(callData);
        require(!ok, "expected revert");
    }

    function testMetadata() public view {
        require(keccak256(bytes(token.name())) == keccak256("Bigt-Ai"), "name");
        require(keccak256(bytes(token.symbol())) == keccak256("BIG"), "symbol");
        require(token.decimals() == 6, "decimals");
        require(token.cap() == CAP, "cap");
        require(token.totalSupply() == 0, "initial supply");
        require(token.hasRole(token.DEFAULT_ADMIN_ROLE(), admin), "admin role");
        require(token.hasRole(token.MINTER_ROLE(), minter), "minter role");
    }

    function testMintOnlyMinter() public {
        // The admin is not a minter by construction.
        expectRevert(abi.encodeCall(token.mint, (alice, 1)), address(token));
        // A random holder cannot mint either.
        vm.prank(alice);
        expectRevert(abi.encodeCall(token.mint, (alice, 1)), address(token));
        // The actual minter can.
        vm.prank(minter);
        token.mint(alice, 7);
        require(token.balanceOf(alice) == 7, "minted");
    }

    function testMintRespectsCap() public {
        BigtAiToken selfMint = new BigtAiToken(address(this), address(this), 10);
        selfMint.mint(alice, 10);
        require(selfMint.totalSupply() == 10, "minted to cap");
        expectRevert(abi.encodeCall(selfMint.mint, (alice, 1)), address(selfMint));
    }

    function testTransferApproveTransferFrom() public {
        BigtAiToken selfMint = new BigtAiToken(address(this), address(this), CAP);
        selfMint.mint(alice, 1_000);

        // The admin has no allowance: it cannot move a holder's balance.
        expectRevert(abi.encodeCall(selfMint.transferFrom, (alice, bob, 1)), address(selfMint));

        vm.prank(alice);
        require(selfMint.transfer(bob, 400), "transfer");
        require(selfMint.balanceOf(alice) == 600, "alice balance");
        require(selfMint.balanceOf(bob) == 400, "bob balance");

        vm.prank(alice);
        require(selfMint.approve(address(this), 200), "approve");
        require(selfMint.allowance(alice, address(this)) == 200, "allowance");
        require(selfMint.transferFrom(alice, bob, 200), "transferFrom");
        require(selfMint.balanceOf(bob) == 600, "bob after transferFrom");
        require(selfMint.allowance(alice, address(this)) == 0, "allowance spent");
    }

    function testZeroAddressRejected() public {
        BigtAiToken selfMint = new BigtAiToken(address(this), address(this), CAP);
        expectRevert(abi.encodeCall(selfMint.mint, (address(0), 1)), address(selfMint));
        selfMint.mint(alice, 10);
        vm.prank(alice);
        expectRevert(abi.encodeWithSignature("transfer(address,uint256)", address(0), 1), address(selfMint));
        expectRevert(abi.encodeCall(selfMint.approve, (address(0), 1)), address(selfMint));
    }

    function testAdminCannotMoveHolderFunds() public {
        BigtAiToken selfMint = new BigtAiToken(admin, minter, CAP);
        vm.prank(minter);
        selfMint.mint(alice, 10);
        // Even the admin/minter has no transferFrom allowance over a holder.
        vm.prank(admin);
        expectRevert(
            abi.encodeWithSignature("transferFrom(address,address,uint256)", alice, bob, 1), address(selfMint)
        );
    }

    function testRoleRotation() public {
        BigtAiToken selfMint = new BigtAiToken(address(this), minter, CAP);
        bytes32 minterRole = selfMint.MINTER_ROLE();
        require(selfMint.hasRole(minterRole, minter), "initial minter");
        selfMint.revokeRole(minterRole, minter);
        require(!selfMint.hasRole(minterRole, minter), "rotated out");
        // Only the admin can rotate again; `minter` cannot grant itself back.
        vm.prank(minter);
        expectRevert(abi.encodeCall(selfMint.grantRole, (minterRole, minter)), address(selfMint));
        selfMint.grantRole(minterRole, minter);
        require(selfMint.hasRole(minterRole, minter), "rotated back");
    }

    function testHolderCanRenounceOwnAdminRole() public {
        BigtAiToken selfMint = new BigtAiToken(admin, minter, CAP);
        bytes32 adminRole = selfMint.DEFAULT_ADMIN_ROLE();
        vm.prank(admin);
        selfMint.renounceRole(adminRole, admin);
        require(!selfMint.hasRole(adminRole, admin), "renounced");
    }
}
