/**
 * P2P payment-profile QR helpers.
 *
 * The engine stores an optional QR image (a `data:image/...;base64,...` string)
 * on the seller's collection profile and freezes it into the payment
 * instructions (`docs/p2p.md` §9). The image cap matches the engine's
 * `MAX_RECEIPT_CHARS` (700_000 characters ≈ 512 KiB binary) so a client-side
 * selection cannot fail only after the profile is submitted.
 */
export const MAX_PROFILE_QR_CHARS = 700_000;

export type ProfileQrVerdict = 'ok' | 'invalid' | 'too-large';

/** Validate a QR image data URL before saving it to the seller profile. */
export function profileQrVerdict(value: string): ProfileQrVerdict {
  const qr = (value ?? '').trim();
  if (!qr) return 'invalid';
  if (qr.length > MAX_PROFILE_QR_CHARS) return 'too-large';
  if (!/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i.test(qr)) return 'invalid';
  return 'ok';
}

/** Build the data URL saved on the profile from a picked image's bytes. */
export function profileQrDataUrl(mimeType: string | undefined, base64: string): string {
  const mime = mimeType && /^image\/[a-z0-9.+-]+$/i.test(mimeType)
    ? mimeType.toLowerCase()
    : 'image/png';
  return `data:${mime};base64,${base64}`;
}

/** Rails whose personal collection commonly uses a scan-to-pay QR image. */
export function railUsesQr(rail: string): boolean {
  return rail === 'wechat' || rail === 'alipay';
}
