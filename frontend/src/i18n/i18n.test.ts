import { describe, expect, it } from 'vitest';
import { de } from './de';
import { en } from './en';
import { es } from './es';
import { fr } from './fr';
import { it as itDict } from './it';

function extractPlaceholders(value: string): string[] {
  return Array.from(value.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]).sort();
}

const LOCALES: Array<[string, Record<string, string>]> = [
  ['fr', fr],
  ['es', es],
  ['it', itDict],
  ['de', de],
];

describe('i18n multi-locale parity', () => {
  it('has identical keys across EN, FR, ES, IT, and DE', () => {
    const enKeys = Object.keys(en).sort();
    for (const [code, dict] of LOCALES) {
      expect(Object.keys(dict).sort(), `key mismatch in ${code}`).toEqual(enKeys);
    }
  });

  it('has non-empty translations and matching placeholders for every key', () => {
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      const enVal = en[key];
      expect(enVal.trim().length, `empty EN value for ${key}`).toBeGreaterThan(0);
      const enPh = extractPlaceholders(enVal);
      for (const [code, dict] of LOCALES) {
        const val = dict[key];
        expect(val.trim().length, `empty ${code.toUpperCase()} value for ${key}`).toBeGreaterThan(0);
        expect(
          extractPlaceholders(val),
          `placeholder mismatch in ${code.toUpperCase()} for ${key}`
        ).toEqual(enPh);
      }
    }
  });
});
