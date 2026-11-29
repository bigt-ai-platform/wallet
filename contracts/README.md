# BIG on Ethereum (ERC-20)

`BigtAiToken.sol` is the Ethereum representation of native BIG (`bc` on the
Bigt-Ai order chain). It has **6 decimals**, symbol **BIG**, and an immutable
cap. It is minted only by the federated bridge's HSM/MPC minter and has no
owner-drain, proxy or upgrade path.

This directory is a standalone Foundry project. It is intentionally **not** a
workspace package: it adds no root lockfile/dependency drift.

## Contract facts

| Property | Value |
|---|---|
| name / symbol | `Bigt-Ai` / `BIG` |
| decimals | `6` (same as native BIG) |
| cap | immutable, deploy-time; recommended `10^17` raw = 100 billion BIG |
| privileged action | `mint(address,uint256)` with `MINTER_ROLE`, bounded by cap |
| roles | `DEFAULT_ADMIN_ROLE` (rotation), `MINTER_ROLE` (bridge minter) |
| upgradeable | no |
| owner drain | no; `transferFrom` needs the holder's allowance |

## Build and test

```bash
cd contracts
forge test
```

The token uses **OpenZeppelin Contracts v5.0.2** (`ERC20` + `AccessControl`),
vendored under `lib/openzeppelin-contracts` with its MIT license so the project
builds offline without a git submodule. The tests use only the Foundry cheatcode
VM (no forge-std): metadata, decimals, cap, non-minter mint,
transfer/approve/transferFrom, zero address, role rotation, and that neither the
admin nor the minter can move a holder's balance.

## Deploy

1. Decide the admin (mainnet: a Safe/multisig) and the minter (the bridge's
   HSM/MPC address; it must **not** be the admin).
2. Deploy with the cap (required — the script has no implicit default, so a
   missing `BIG_CAP` fails instead of shipping an unintended supply bound):

   ```bash
   BIG_ADMIN=0x… BIG_MINTER=0x… BIG_CAP=100000000000000000 \
     forge script script/Deploy.s.sol \
     --rpc-url "$SEPOLIA_RPC_URL" --private-key "$DEPLOYER_KEY" --broadcast
   ```

3. Verify the source on the explorer:

   ```bash
   forge verify-contract <address> src/BigtAiToken.sol:BigtAiToken \
     --chain sepolia --constructor-args $(cast abi-encode \
     "constructor(address,address,uint256)" "$BIG_ADMIN" "$BIG_MINTER" "$BIG_CAP")
   ```

4. Put the address into the issuer's `ASSETS_JSON` row as `contract` and
   `bridge.evmToken` (the issuer publishes it to the wallet; never hardcode it in
   the app).

Do not deploy from a key committed to the repository, and do not grant
`MINTER_ROLE` to an EOA without an HSM/MPC policy.

## Trust model

This is a **federated/custodial** bridge, not the L0 vault peg. The issuer
verifies an L1 BIG payment before minting, and verifies an ERC-20 transfer at
Ethereum finality before paying L1 BIG. Operators can pause both directions;
mint authority is capped on-chain and in the issuer ledger. See
`docs/big-ethereum-bridge.md` for the runbook and `docs/external-assets.md` §1
for why an L0 trustless peg needs a different relayer.
