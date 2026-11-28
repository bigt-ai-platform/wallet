/**
 * Merge a fresh `/swaps/mine` response into the list already on screen.
 *
 * The engine returns the latest event per swap and `seq` is monotonic per swap,
 * so the higher `seq` is the newer state — regardless of which HTTP response
 * arrived last. Without this a late (older) response could move a swap
 * backwards: a copy without an open `dispute` (or without an arbitrated
 * `refund`) would make a frozen trade look payable again, and the card would
 * re-show the payment details.
 *
 * Membership/order come from the incoming response when it is the **newest**
 * load. A superseded (still successful) response must not remove or reorder
 * rows, but its content can still advance a swap: a dispute that only the
 * earlier response carried must not be lost just because a later poll started
 * (and failed) in the meantime.
 */
export function mergeSwaps<T extends { swapId: string; seq?: number }>(
  prev: readonly T[],
  incoming: readonly T[],
  opts: { replaceMembership?: boolean } = {},
): T[] {
  const replaceMembership = opts.replaceMembership !== false;
  const prevById = new Map(prev.map((swap) => [swap.swapId, swap]));
  const nextById = new Map(incoming.map((swap) => [swap.swapId, swap]));
  /** The newer of two copies of one swap (incoming wins a tie). */
  const newer = (a?: T, b?: T): T | undefined => {
    if (!a) return b;
    if (!b) return a;
    return typeof a.seq === 'number' &&
      typeof b.seq === 'number' &&
      a.seq > b.seq
      ? a
      : b;
  };
  const content = new Map<string, T>();
  for (const id of new Set([...prevById.keys(), ...nextById.keys()])) {
    const merged = newer(prevById.get(id), nextById.get(id));
    if (merged) content.set(id, merged);
  }

  if (replaceMembership) {
    return incoming.map((swap) => content.get(swap.swapId) ?? swap);
  }

  // Superseded response: keep what is displayed, let newer content through, and
  // show a swap that appeared since (never drop one).
  const out = prev.map((swap) => content.get(swap.swapId) ?? swap);
  const shown = new Set(out.map((swap) => swap.swapId));
  for (const swap of incoming) {
    if (!shown.has(swap.swapId)) out.push(content.get(swap.swapId) ?? swap);
  }
  return out;
}
