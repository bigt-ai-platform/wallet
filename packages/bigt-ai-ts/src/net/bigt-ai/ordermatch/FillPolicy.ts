/**
 * Decides whether a candidate fill may be executed.
 *
 * A price and quantity can both be positive while the rounded base leg is
 * zero; settling such a fill would hand the seller's tokens over for nothing.
 * The order book passes the chain rule here so a rejected fill leaves the
 * resting order untouched.
 */
export interface FillPolicy {
    payable(price: bigint, quantity: bigint): boolean;
}
