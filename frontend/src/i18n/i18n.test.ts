import { describe, expect, it } from 'vitest';
import { en } from './en';
import { fr } from './fr';

function extractPlaceholders(value: string): string[] {
  return Array.from(value.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]).sort();
}

describe('i18n EN/FR parity', () => {
  it('has identical keys in English and French', () => {
    const enKeys = Object.keys(en).sort();
    const frKeys = Object.keys(fr).sort();
    expect(frKeys).toEqual(enKeys);
  });

  it('has non-empty translations and matching placeholders for every key', () => {
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      const enVal = en[key];
      const frVal = fr[key];
      expect(enVal.trim().length, `empty EN value for ${key}`).toBeGreaterThan(0);
      expect(frVal.trim().length, `empty FR value for ${key}`).toBeGreaterThan(0);
      expect(
        extractPlaceholders(frVal),
        `placeholder mismatch for ${key}`
      ).toEqual(extractPlaceholders(enVal));
    }
  });
});
