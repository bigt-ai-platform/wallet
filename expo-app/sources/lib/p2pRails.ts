/**
 * Payment-rail display names (P2P fiat rails).
 *
 * The engine and the wire records identify a rail by its protocol id
 * (`wechat`, `alipay`, `bank`, `stripe`). Those ids are not user-facing text —
 * showing them raw leaves the UI in lowercase English in every language — so
 * every surface renders them through this one mapping. Brand names (WeChat,
 * Alipay, Stripe) stay as-is outside Chinese; the generic bank rail is
 * translated.
 *
 * Unknown ids fall through unchanged so a future rail still renders something
 * sensible instead of an empty string.
 */
export const RAIL_I18N_KEYS: Record<string, string> = {
  wechat: 'p2p.railWechat',
  alipay: 'p2p.railAlipay',
  bank: 'p2p.railBank',
  stripe: 'p2p.railStripe',
  // Legacy read-only label for swaps/ads created before the Stripe migration.
  paypal: 'p2p.railPaypal',
};

/** Localized rail name, e.g. `wechat` → 微信 / WeChat / Bank → 銀行. */
export function railLabel(t: (key: string) => string, rail: string): string {
  const key = RAIL_I18N_KEYS[rail];
  return key ? t(key) : rail;
}

/** Default currency for a single rail (docs/p2p.md §7). */
export function railCurrency(rail: string): 'USD' | 'CNY' {
  return rail === 'stripe' || rail === 'paypal' ? 'USD' : 'CNY';
}

/**
 * Default currency for a selected rail set. A Stripe-only ad defaults to USD
 * (the on-ramp quote); any ad that also accepts a CNY rail (WeChat/Alipay/Bank)
 * defaults to CNY, so Stripe can be offered alongside WeChat QR in CNY.
 */
export function railsCurrency(rails: readonly string[]): 'USD' | 'CNY' {
  return rails.length > 0 && rails.every((rail) => rail === 'stripe' || rail === 'paypal') ? 'USD' : 'CNY';
}

/**
 * Next selected rail set for the ad form. Rails are a Binance-style
 * multi-select set: selecting adds a rail, selecting an active rail removes it,
 * and the last rail cannot be removed. The ad's currency field remains
 * editable, so a Stripe rail can also quote CNY directly.
 */
export function toggleRailSelection(current: readonly string[], rail: string): string[] {
  if (current.includes(rail)) {
    return current.length > 1 ? current.filter((entry) => entry !== rail) : [rail];
  }
  return [...current, rail];
}
