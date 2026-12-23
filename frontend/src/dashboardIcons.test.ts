import { describe, expect, it } from 'vitest';
import {
  DASHBOARD_ICONS_CDN,
  buildAutoIconUrls,
  dashboardIconUrl,
  searchDashboardIcons,
  slugifyAppName,
  type DashboardIconEntry,
} from './dashboardIcons';

const SAMPLE_CATALOG: DashboardIconEntry[] = [
  {
    slug: 'uptime-kuma',
    preferredSlug: 'uptime-kuma-light',
    aliases: ['kuma'],
    categories: ['monitoring'],
  },
  {
    slug: 'nextcloud',
    preferredSlug: 'nextcloud',
    aliases: ['nc'],
    categories: ['cloud', 'files'],
  },
  {
    slug: 'n8n',
    preferredSlug: 'n8n',
    aliases: [],
    categories: ['automation'],
  },
];

describe('dashboardIcons helpers', () => {
  it('slugifies accented and spaced names cleanly', () => {
    expect(slugifyAppName('  Uptime Kuma! ')).toBe('uptime-kuma');
    expect(slugifyAppName('Réseau & Sécurité')).toBe('reseau-securite');
  });

  it('builds valid jsDelivr webp URLs', () => {
    expect(dashboardIconUrl('uptime-kuma')).toBe(
      `${DASHBOARD_ICONS_CDN}/webp/uptime-kuma.webp`
    );
  });

  it('resolves exact slugs, aliases, preferred light variants, and offline fallback', () => {
    expect(buildAutoIconUrls(['Uptime Kuma'], SAMPLE_CATALOG)).toEqual([
      dashboardIconUrl('uptime-kuma-light'),
    ]);
    expect(buildAutoIconUrls(['kuma'], SAMPLE_CATALOG)).toEqual([
      dashboardIconUrl('uptime-kuma-light'),
    ]);
    expect(buildAutoIconUrls(['unknown-app'], SAMPLE_CATALOG)).toEqual([]);

    // Offline fallback before catalog loads (only includes first-part slug when length >= 3)
    expect(buildAutoIconUrls(['My Nextcloud'])).toEqual([
      dashboardIconUrl('my-nextcloud'),
    ]);
    expect(buildAutoIconUrls(['Home Assistant'])).toEqual([
      dashboardIconUrl('home-assistant'),
      dashboardIconUrl('home'),
    ]);
  });

  it('searches and respects result limits', () => {
    expect(searchDashboardIcons(SAMPLE_CATALOG, 'next', 10)[0]?.slug).toBe('nextcloud');
    expect(searchDashboardIcons(SAMPLE_CATALOG, 'monitoring', 10).map((e) => e.slug)).toEqual([
      'uptime-kuma',
    ]);
    expect(searchDashboardIcons(SAMPLE_CATALOG, '', 2)).toHaveLength(2);
  });
});
