/**
 * Prometheus text metrics.
 *
 * One line per asset — never an aggregate — because `supply <= reserve` is a
 * per-asset property and averaging it hides exactly the failure we care about.
 */

import { supplyWithinReserve, type OperationStatus, type ReserveEntry } from './domain.js';

export type StatusCounts = Record<OperationStatus, number>;

/**
 * One bridge asset's reconciliation state. `null` means the on-chain probe was
 * unavailable: the series is emitted as `NaN` (never as 0, which would look
 * healthy) so an alert can distinguish "zero" from "unknown".
 */
export interface BridgeMetrics {
  assetId: string;
  paused: boolean;
  pendingWrapRaw: bigint;
  pendingUnwrapRaw: bigint;
  paidUnwrapRaw: bigint;
  onChainTotalSupply: bigint | null;
  erc20CustodyRaw: bigint | null;
  l1CustodyBalanceRaw: bigint | null;
  /** 1 healthy, 0 breach, -1 unknown (probe failed). */
  invariantOk: 1 | 0 | -1;
  failedWraps: number;
  failedUnwraps: number;
}

export function emptyStatusCounts(): StatusCounts {
  return { pending: 0, processing: 0, completed: 0, failed: 0, refunded: 0 };
}

export function renderMetrics(
  reserves: ReserveEntry[],
  counts: StatusCounts,
  bridges: BridgeMetrics[] = [],
): string {
  const lines: string[] = [];
  const healthy = reserves.every(supplyWithinReserve);

  lines.push('# HELP asset_issuer_healthy 1 when every asset satisfies supply <= reserve');
  lines.push('# TYPE asset_issuer_healthy gauge');
  lines.push(`asset_issuer_healthy ${healthy ? 1 : 0}`);

  lines.push('# HELP asset_issuer_reserve_raw External reserve, smallest L1 units');
  lines.push('# TYPE asset_issuer_reserve_raw gauge');
  for (const entry of reserves) {
    lines.push(`asset_issuer_reserve_raw{asset="${escape(entry.assetId)}"} ${entry.reserveRaw.toString()}`);
  }

  lines.push('# HELP asset_issuer_supply_raw Issued L1 supply, smallest units');
  lines.push('# TYPE asset_issuer_supply_raw gauge');
  for (const entry of reserves) {
    lines.push(`asset_issuer_supply_raw{asset="${escape(entry.assetId)}"} ${entry.supplyRaw.toString()}`);
  }

  lines.push('# HELP asset_issuer_dust_raw Conversion dust carried in the reserve');
  lines.push('# TYPE asset_issuer_dust_raw gauge');
  for (const entry of reserves) {
    lines.push(`asset_issuer_dust_raw{asset="${escape(entry.assetId)}"} ${entry.dustRaw.toString()}`);
  }

  lines.push('# HELP asset_issuer_operations Operations by status');
  lines.push('# TYPE asset_issuer_operations gauge');
  for (const status of Object.keys(counts) as OperationStatus[]) {
    lines.push(`asset_issuer_operations{status="${status}"} ${counts[status]}`);
  }

  if (bridges.length > 0) {
    lines.push('# HELP asset_issuer_bridge_paused 1 when the bridge operator paused both directions');
    lines.push('# TYPE asset_issuer_bridge_paused gauge');
    lines.push('# HELP asset_issuer_bridge_invariant_ok 1 healthy, 0 breach, -1 on-chain state unknown');
    lines.push('# TYPE asset_issuer_bridge_invariant_ok gauge');
    lines.push('# HELP asset_issuer_bridge_pending_wrap_raw Admitted wraps whose ERC-20 mint has not run');
    lines.push('# TYPE asset_issuer_bridge_pending_wrap_raw gauge');
    lines.push('# HELP asset_issuer_bridge_pending_unwrap_raw Unsettled unwraps (ERC-20 in custody)');
    lines.push('# TYPE asset_issuer_bridge_pending_unwrap_raw gauge');
    lines.push('# HELP asset_issuer_bridge_paid_unwrap_raw Broadcast L1 payouts not yet settled in the ledger');
    lines.push('# TYPE asset_issuer_bridge_paid_unwrap_raw gauge');
    lines.push('# HELP asset_issuer_bridge_onchain_supply_raw ERC-20 totalSupply (NaN when the probe failed)');
    lines.push('# TYPE asset_issuer_bridge_onchain_supply_raw gauge');
    lines.push('# HELP asset_issuer_bridge_erc20_custody_raw ERC-20 backing recorded unwraps (not a balanceOf scan)');
    lines.push('# TYPE asset_issuer_bridge_erc20_custody_raw gauge');
    lines.push('# HELP asset_issuer_bridge_l1_custody_raw Liquid native BIG at the L1 custody address (confirmed, unspent)');
    lines.push('# TYPE asset_issuer_bridge_l1_custody_raw gauge');
    lines.push('# HELP asset_issuer_bridge_failed_operations Failed bridge operations awaiting reconciliation');
    lines.push('# TYPE asset_issuer_bridge_failed_operations gauge');
    for (const bridge of bridges) {
      const asset = escape(bridge.assetId);
      const value = (raw: bigint | null): string => (raw === null ? 'NaN' : raw.toString());
      lines.push(`asset_issuer_bridge_paused{asset="${asset}"} ${bridge.paused ? 1 : 0}`);
      lines.push(`asset_issuer_bridge_invariant_ok{asset="${asset}"} ${bridge.invariantOk}`);
      lines.push(`asset_issuer_bridge_pending_wrap_raw{asset="${asset}"} ${bridge.pendingWrapRaw.toString()}`);
      lines.push(`asset_issuer_bridge_pending_unwrap_raw{asset="${asset}"} ${bridge.pendingUnwrapRaw.toString()}`);
      lines.push(`asset_issuer_bridge_paid_unwrap_raw{asset="${asset}"} ${bridge.paidUnwrapRaw.toString()}`);
      lines.push(`asset_issuer_bridge_onchain_supply_raw{asset="${asset}"} ${value(bridge.onChainTotalSupply)}`);
      lines.push(`asset_issuer_bridge_erc20_custody_raw{asset="${asset}"} ${value(bridge.erc20CustodyRaw)}`);
      lines.push(`asset_issuer_bridge_l1_custody_raw{asset="${asset}"} ${value(bridge.l1CustodyBalanceRaw)}`);
      lines.push(`asset_issuer_bridge_failed_operations{asset="${asset}",kind="wrap"} ${bridge.failedWraps}`);
      lines.push(`asset_issuer_bridge_failed_operations{asset="${asset}",kind="unwrap"} ${bridge.failedUnwraps}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function escape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
}
