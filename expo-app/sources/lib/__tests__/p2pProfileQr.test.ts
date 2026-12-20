import { describe, expect, it } from 'vitest';
import {
  MAX_PROFILE_QR_CHARS, profileQrDataUrl, profileQrVerdict, railUsesQr,
} from '../p2pProfileQr';

describe('P2P profile QR helpers', () => {
  it('accepts image data URLs within the engine cap', () => {
    expect(profileQrVerdict('data:image/png;base64,iVBORw0KGgo=')).toBe('ok');
    expect(profileQrVerdict(' data:image/jpeg;base64, /9j/4AAQ ')).toBe('ok');
  });

  it('rejects non-image payloads and oversized images', () => {
    expect(profileQrVerdict('')).toBe('invalid');
    expect(profileQrVerdict('https://example.test/qr.png')).toBe('invalid');
    expect(profileQrVerdict('data:text/html;base64,PGh0bWw+')).toBe('invalid');
    expect(profileQrVerdict('data:image/png;base64,***')).toBe('invalid');
    const large = `data:image/png;base64,${'A'.repeat(MAX_PROFILE_QR_CHARS)}`;
    expect(profileQrVerdict(large)).toBe('too-large');
  });

  it('normalizes the MIME type and defaults an unknown one to PNG', () => {
    expect(profileQrDataUrl('IMAGE/JPEG', 'abc')).toBe('data:image/jpeg;base64,abc');
    expect(profileQrDataUrl('text/html', 'abc')).toBe('data:image/png;base64,abc');
    expect(profileQrDataUrl(undefined, 'abc')).toBe('data:image/png;base64,abc');
  });

  it('offers QR upload for the scan-to-pay rails only', () => {
    expect(railUsesQr('wechat')).toBe(true);
    expect(railUsesQr('alipay')).toBe(true);
    expect(railUsesQr('bank')).toBe(false);
    expect(railUsesQr('stripe')).toBe(false);
    expect(railUsesQr('paypal')).toBe(false);
  });
});
