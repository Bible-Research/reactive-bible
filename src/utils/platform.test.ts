import { afterEach, describe, expect, it } from 'vitest';
import { isIOS } from './platform';

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 ' +
  'Mobile/15E148 Safari/604.1';
const IPAD_UA =
  'Mozilla/5.0 (iPad; CPU OS 16_7 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 ' +
  'Mobile/15E148 Safari/604.1';
const IPOD_UA =
  'Mozilla/5.0 (iPod touch; CPU iPhone OS 15_8 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 ' +
  'Mobile/15E148 Safari/604.1';
const MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 ' +
  'Safari/605.1.15';
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

const originals = {
  userAgent: Object.getOwnPropertyDescriptor(
    window.navigator,
    'userAgent',
  ),
  platform: Object.getOwnPropertyDescriptor(
    window.navigator,
    'platform',
  ),
  maxTouchPoints: Object.getOwnPropertyDescriptor(
    window.navigator,
    'maxTouchPoints',
  ),
};

const stubNavigator = (
  userAgent: string,
  platform: string,
  maxTouchPoints: number,
): void => {
  const define = (key: string, value: unknown): void => {
    Object.defineProperty(window.navigator, key, {
      configurable: true,
      value,
    });
  };
  define('userAgent', userAgent);
  define('platform', platform);
  define('maxTouchPoints', maxTouchPoints);
};

afterEach(() => {
  for (const [key, desc] of Object.entries(originals)) {
    if (desc) {
      Object.defineProperty(window.navigator, key, desc);
    } else {
      delete (window.navigator as unknown as Record<string, unknown>)[
        key
      ];
    }
  }
});

describe('isIOS', () => {
  it('is true for an iPhone user agent', () => {
    stubNavigator(IPHONE_UA, 'iPhone', 5);
    expect(isIOS()).toBe(true);
  });

  it('is true for an iPad user agent', () => {
    stubNavigator(IPAD_UA, 'iPad', 5);
    expect(isIOS()).toBe(true);
  });

  it('is true for an iPod user agent', () => {
    stubNavigator(IPOD_UA, 'iPod', 5);
    expect(isIOS()).toBe(true);
  });

  it('is true for iPadOS reporting MacIntel with multi-touch', () => {
    stubNavigator(MAC_UA, 'MacIntel', 5);
    expect(isIOS()).toBe(true);
  });

  it('is false for a real Mac (MacIntel, no touch)', () => {
    stubNavigator(MAC_UA, 'MacIntel', 0);
    expect(isIOS()).toBe(false);
  });

  it('is false for a single-touch MacIntel device', () => {
    stubNavigator(MAC_UA, 'MacIntel', 1);
    expect(isIOS()).toBe(false);
  });

  it('is false for Android', () => {
    stubNavigator(ANDROID_UA, 'Linux armv8l', 5);
    expect(isIOS()).toBe(false);
  });
});
