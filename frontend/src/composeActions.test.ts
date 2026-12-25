import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DOWN_OPTIONS,
  DEFAULT_STACK_LOGS_REFRESH_SECS,
  DEFAULT_UP_OPTIONS,
  buildComposeCommandPreview,
  normalizeLogsRefreshSecs,
  resolveSelectedStackName,
} from './composeActions';

describe('composeActions helpers', () => {
  it('formats default and custom docker compose up commands', () => {
    expect(buildComposeCommandPreview('up', DEFAULT_UP_OPTIONS)).toBe(
      'docker compose up -d --remove-orphans'
    );
    expect(
      buildComposeCommandPreview('up', {
        remove_orphans: false,
        force_recreate: true,
        no_recreate: false,
        build: true,
        pull_always: true,
      })
    ).toBe('docker compose up -d --force-recreate --build --pull always');
  });

  it('formats default and custom docker compose down commands', () => {
    expect(buildComposeCommandPreview('down', DEFAULT_DOWN_OPTIONS)).toBe(
      'docker compose down --remove-orphans'
    );
    expect(
      buildComposeCommandPreview('down', {
        remove_orphans: false,
        volumes: true,
        rmi: 'local',
      })
    ).toBe('docker compose down --volumes --rmi local');
    expect(
      buildComposeCommandPreview('down', {
        remove_orphans: true,
        volumes: false,
        rmi: 'all',
      })
    ).toBe('docker compose down --remove-orphans --rmi all');
  });

  it('formats restart and update commands', () => {
    expect(buildComposeCommandPreview('restart')).toBe('docker compose restart');
    expect(buildComposeCommandPreview('update')).toBe(
      'docker compose pull && docker compose up -d --remove-orphans'
    );
  });

  it('normalizes stack logs refresh intervals safely', () => {
    expect(normalizeLogsRefreshSecs(0)).toBe(0);
    expect(normalizeLogsRefreshSecs(2)).toBe(2);
    expect(normalizeLogsRefreshSecs(10)).toBe(10);
    expect(normalizeLogsRefreshSecs(300)).toBe(300);
    expect(normalizeLogsRefreshSecs('15')).toBe(15);
    expect(normalizeLogsRefreshSecs(1)).toBe(DEFAULT_STACK_LOGS_REFRESH_SECS);
    expect(normalizeLogsRefreshSecs(-5)).toBe(DEFAULT_STACK_LOGS_REFRESH_SECS);
    expect(normalizeLogsRefreshSecs(301)).toBe(DEFAULT_STACK_LOGS_REFRESH_SECS);
    expect(normalizeLogsRefreshSecs(Number.NaN)).toBe(DEFAULT_STACK_LOGS_REFRESH_SECS);
    expect(normalizeLogsRefreshSecs(undefined)).toBe(DEFAULT_STACK_LOGS_REFRESH_SECS);
  });

  it('preserves currently selected stack across refreshes and falls back cleanly', () => {
    const list = [{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }];
    expect(resolveSelectedStackName('beta', list)).toBe('beta');
    expect(resolveSelectedStackName(null, list)).toBe('alpha');
    expect(resolveSelectedStackName('removed', list)).toBe('alpha');
    expect(resolveSelectedStackName('beta', [])).toBeNull();
    expect(resolveSelectedStackName(null, [])).toBeNull();
  });
});
