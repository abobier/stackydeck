import { describe, expect, it } from 'vitest';
import { normalizeThemeMode, resolveTheme } from './theme';

describe('theme helpers', () => {
  it('normalizes valid and invalid theme mode values', () => {
    expect(normalizeThemeMode('light')).toBe('light');
    expect(normalizeThemeMode('dark')).toBe('dark');
    expect(normalizeThemeMode('auto')).toBe('auto');
    expect(normalizeThemeMode('system')).toBe('auto');
    expect(normalizeThemeMode(null)).toBe('auto');
    expect(normalizeThemeMode(undefined)).toBe('auto');
  });

  it('resolves explicit and automatic theme modes accurately', () => {
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('light', false)).toBe('light');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('auto', true)).toBe('dark');
    expect(resolveTheme('auto', false)).toBe('light');
  });
});
