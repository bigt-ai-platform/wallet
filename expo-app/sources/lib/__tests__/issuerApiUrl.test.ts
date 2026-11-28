import { describe, it, expect } from 'vitest';
import { issuerApiUrl } from '../issuerApiUrl';

const PROD = 'https://wallet.bigt.ai/issuer';

describe('issuerApiUrl', () => {
  it('uses the public issuer on a native (Android/Capacitor) build', () => {
    // The Capacitor app is a wrap of the static export and has no same-origin
    // /issuer proxy of its own, so it talks to the apex vhost directly.
    expect(issuerApiUrl({ env: undefined, isWebBrowser: false, prodUrl: PROD })).toBe(PROD);
  });

  it('stays empty in a plain browser build that baked no proxy', () => {
    // e2e/dev exports do not go through deploy/tag.sh; the deposit page then
    // shows "not configured" instead of pointing at a path nobody serves.
    expect(issuerApiUrl({ env: undefined, isWebBrowser: true, prodUrl: PROD })).toBe('');
    expect(issuerApiUrl({ env: '  ', isWebBrowser: true, prodUrl: PROD })).toBe('');
  });

  it('honours a baked EXPO_PUBLIC_ISSUER_API_URL over every default', () => {
    // deploy/tag.sh bakes the same-origin path for the web image.
    expect(issuerApiUrl({ env: '/issuer', isWebBrowser: true, prodUrl: PROD })).toBe('/issuer');
    expect(issuerApiUrl({ env: 'https://issuer.example', isWebBrowser: false, prodUrl: PROD }))
      .toBe('https://issuer.example');
  });
});
