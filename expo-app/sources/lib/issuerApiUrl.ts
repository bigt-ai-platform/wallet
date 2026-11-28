/**
 * Resolve the USDT asset-issuer base URL (services/asset-issuer) for a build.
 *
 * The issuer is a host-side service, so where it lives depends on how the app
 * is delivered — the same split as the P2P engine (`lib/p2pEngineUrl.ts`):
 *
 * - `EXPO_PUBLIC_ISSUER_API_URL`, when baked at build time, always wins
 *   (`deploy/tag.sh` bakes the web build's same-origin `/issuer`; a build
 *   against a specific issuer can bake that host instead);
 * - a plain browser production build has no same-origin proxy from an unknown
 *   host, so it stays empty unless the build baked one;
 * - native/Android is a Capacitor wrap of the static export (`IS_WEB_BROWSER`
 *   is false) with no `/issuer` proxy of its own, so it uses the public issuer
 *   directly, like the L0/L1 endpoints and `/p2p`.
 *
 * Every value is a "not configured / unreachable" alternative, never a guess:
 * `services/ethBridge.ts` returns no deposit address and the wallet omits the
 * issuer-backed market when the issuer does not answer (`lib/issuerQuote.ts`),
 * so a deployment without the issuer fails closed.
 *
 * Kept pure (no react-native `Platform`/Capacitor import) so it is unit
 * testable; `constants/app.ts` supplies the platform flags.
 */
export function issuerApiUrl(opts: {
  env: string | undefined;
  isWebBrowser: boolean;
  prodUrl: string;
}): string {
  const env = (opts.env ?? '').trim();
  if (env) return env;
  return opts.isWebBrowser ? '' : opts.prodUrl;
}
