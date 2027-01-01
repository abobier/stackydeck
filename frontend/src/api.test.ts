import { describe, expect, it } from 'vitest';
import { formatBps, formatBytes, formatUptime, parseNdjsonLines } from './api';

describe('formatting helpers', () => {
  it('formats bytes in English and French locales', () => {
    expect(formatBytes(0, 'en')).toBe('0 B');
    expect(formatBytes(-10, 'fr')).toBe('0 B');
    expect(formatBytes(1024, 'en')).toBe('1.0 KB');
    expect(formatBytes(1024, 'fr')).toBe('1.0 Ko');
    expect(formatBytes(1024 * 1024 * 5, 'en', 0)).toBe('5 MB');
    expect(formatBytes(1024 * 1024 * 1024 * 2.5, 'fr', 1)).toBe('2.5 Go');
    expect(formatBytes(1024, 'es')).toBe('1.0 KB');
    expect(formatBytes(1024, 'it')).toBe('1.0 KB');
    expect(formatBytes(1024, 'de')).toBe('1.0 KB');
  });

  it('formats bandwidth rates per second', () => {
    expect(formatBps(2048, 'en')).toBe('2.0 KB/s');
    expect(formatBps(2048, 'fr')).toBe('2.0 Ko/s');
  });

  it('formats uptime across minutes, hours, and days', () => {
    expect(formatUptime(120, 'en')).toBe('2m');
    expect(formatUptime(3660, 'en')).toBe('1h 1m');
    expect(formatUptime(90060, 'en')).toBe('1d 1h 1m');
    expect(formatUptime(90060, 'fr')).toBe('1j 1h 1m');
    expect(formatUptime(90060, 'es')).toBe('1d 1h 1m');
    expect(formatUptime(90060, 'it')).toBe('1g 1h 1m');
    expect(formatUptime(90060, 'de')).toBe('1T 1h 1m');
  });

  it('parses NDJSON stream chunks with partial lines and flush', () => {
    const first = parseNdjsonLines<{ type: string; line?: string }>(
      '{"type":"meta"}\n\n{"type":"log","line":"he'
    );
    expect(first.events).toEqual([{ type: 'meta' }]);
    expect(first.rest).toBe('{"type":"log","line":"he');

    const second = parseNdjsonLines<{ type: string; line?: string }>(
      `${first.rest}llo"}\n{"type":"done"}`,
      false
    );
    expect(second.events).toEqual([{ type: 'log', line: 'hello' }]);
    expect(second.rest).toBe('{"type":"done"}');

    const flushed = parseNdjsonLines<{ type: string; line?: string }>(second.rest, true);
    expect(flushed.events).toEqual([{ type: 'done' }]);
    expect(flushed.rest).toBe('');
  });
});
