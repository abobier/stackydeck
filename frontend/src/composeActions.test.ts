import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DOWN_OPTIONS,
  DEFAULT_UP_OPTIONS,
  buildComposeCommandPreview,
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
});
