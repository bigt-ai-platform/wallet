/**
 * Payment-rail display names (P2P fiat rails).
 *
 * The engine and the wire records identify a rail by its protocol id
 * (`wechat`, `alipay`, `bank`, `paypal`). Those ids are not user-facing text —
 * showing them raw leaves the UI in lowercase English in every language — so
 * every surface renders them through this one mapping. Brand names (WeChat,
 * Alipay, PayPal) stay as-is outside Chinese; the generic bank rail is
 * translated.
 *
 * Unknown ids fall through unchanged so a future rail still renders something
 * sensible instead of an empty string.
 */
export const RAIL_I18N_KEYS: Record<string, string> = {
  wechat: 'p2p.railWechat',
  alipay: 'p2p.railAlipay',
  bank: 'p2p.railBank',
  paypal: 'p2p.railPaypal',
};

/** Localized rail name, e.g. `wechat` → 微信 / WeChat / Bank → 銀行. */
export function railLabel(t: (key: string) => string, rail: string): string {
  const key = RAIL_I18N_KEYS[rail];
  return key ? t(key) : rail;
}

/** PayPal quotes USD; the personal collection rails quote CNY (docs/p2p.md §7). */
export function railCurrency(rail: string): 'USD' | 'CNY' {
  return rail === 'paypal' ? 'USD' : 'CNY';
}

/**
 * Next selected rail set for the ad form. A single ad has one currency, so
 * PayPal cannot be mixed with a CNY rail: selecting PayPal makes it the only
 * rail, and selecting a CNY rail while on PayPal switches to that rail.
 * CNY rails still toggle as a multi-select set (Binance-style).
 */
export function toggleRailSelection(current: readonly string[], rail: string): string[] {
  if (rail === 'paypal') return ['paypal'];
  const cnyRails = current.filter((entry) => entry !== 'paypal');
  if (cnyRails.includes(rail)) {
    return cnyRails.length > 1 ? cnyRails.filter((entry) => entry !== rail) : [rail];
  }
  return [...cnyRails, rail];
}
