export const DASHBOARD_ICONS_CDN = 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons';

export interface DashboardIconEntry {
  slug: string;
  preferredSlug: string;
  aliases: string[];
  categories: string[];
}

const POPULAR_SLUGS = [
  'uptime-kuma',
  'nextcloud',
  'n8n',
  'grafana',
  'portainer',
  'vaultwarden',
  'immich',
  'jellyfin',
  'plex',
  'home-assistant',
  'adguard-home',
  'nginx-proxy-manager',
  'gitea',
  'gitlab',
  'wordpress',
  'postgres',
];

export function slugifyAppName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function dashboardIconUrl(slug: string): string {
  return `${DASHBOARD_ICONS_CDN}/webp/${encodeURIComponent(slug)}.webp`;
}

function collectCandidateSlugs(names: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (val: string) => {
    if (val.length >= 2 && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  };

  for (const name of names) {
    if (!name) continue;
    const slug = slugifyAppName(name);
    if (!slug) continue;
    push(slug);
    const firstPart = slug.split('-')[0];
    if (firstPart && firstPart.length >= 3 && firstPart !== slug) {
      push(firstPart);
    }
  }
  return out;
}

export function buildAutoIconUrls(
  names: Array<string | null | undefined>,
  catalog?: DashboardIconEntry[]
): string[] {
  const candidates = collectCandidateSlugs(names);
  if (candidates.length === 0) return [];

  if (catalog && catalog.length > 0) {
    for (const candidate of candidates) {
      const exactSlug = catalog.find((entry) => entry.slug === candidate);
      if (exactSlug) {
        return [dashboardIconUrl(exactSlug.preferredSlug)];
      }
      const exactAlias = catalog.find((entry) => entry.aliases.includes(candidate));
      if (exactAlias) {
        return [dashboardIconUrl(exactAlias.preferredSlug)];
      }
    }
    return [];
  }

  // Direct CDN fallback before metadata.json finishes loading (or if offline)
  return candidates.slice(0, 3).map(dashboardIconUrl);
}

let catalogPromise: Promise<DashboardIconEntry[]> | null = null;

export function loadDashboardIconsCatalog(): Promise<DashboardIconEntry[]> {
  if (catalogPromise) return catalogPromise;

  catalogPromise = fetch(`${DASHBOARD_ICONS_CDN}/metadata.json`)
    .then(async (res) => {
      if (!res.ok) return [] as DashboardIconEntry[];
      const raw = (await res.json()) as Record<
        string,
        {
          aliases?: unknown;
          categories?: unknown;
          colors?: { light?: unknown; dark?: unknown };
        }
      >;
      if (!raw || typeof raw !== 'object') return [] as DashboardIconEntry[];

      const entries: DashboardIconEntry[] = [];
      for (const [slug, meta] of Object.entries(raw)) {
        if (!slug) continue;
        const lightVariant =
          meta && typeof meta.colors?.light === 'string' && meta.colors.light.trim()
            ? meta.colors.light.trim().toLowerCase()
            : '';
        const aliases = Array.isArray(meta?.aliases)
          ? meta.aliases
              .filter((a): a is string => typeof a === 'string')
              .map(slugifyAppName)
              .filter(Boolean)
          : [];
        const categories = Array.isArray(meta?.categories)
          ? meta.categories
              .filter((c): c is string => typeof c === 'string')
              .map((c) => c.trim().toLowerCase())
              .filter(Boolean)
          : [];
        entries.push({
          slug: slug.toLowerCase(),
          preferredSlug: lightVariant || slug.toLowerCase(),
          aliases,
          categories,
        });
      }
      entries.sort((a, b) => a.slug.localeCompare(b.slug));
      return entries;
    })
    .catch(() => [] as DashboardIconEntry[]);

  return catalogPromise;
}

export function searchDashboardIcons(
  catalog: DashboardIconEntry[],
  query: string,
  limit = 16
): DashboardIconEntry[] {
  if (catalog.length === 0) return [];
  const qSlug = slugifyAppName(query);
  const qLower = query.trim().toLowerCase();

  if (!qSlug && !qLower) {
    const popular: DashboardIconEntry[] = [];
    for (const slug of POPULAR_SLUGS) {
      const found = catalog.find((e) => e.slug === slug);
      if (found) popular.push(found);
      if (popular.length >= limit) break;
    }
    return popular.length > 0 ? popular : catalog.slice(0, limit);
  }

  const scored: { entry: DashboardIconEntry; score: number }[] = [];
  for (const entry of catalog) {
    let score = 99;
    if (entry.slug === qSlug) {
      score = 0;
    } else if (qSlug && entry.aliases.includes(qSlug)) {
      score = 1;
    } else if (qSlug && entry.slug.startsWith(qSlug)) {
      score = 2;
    } else if (qSlug && entry.aliases.some((a) => a.startsWith(qSlug))) {
      score = 3;
    } else if (
      (qSlug && entry.slug.includes(qSlug)) ||
      (qSlug && entry.aliases.some((a) => a.includes(qSlug)))
    ) {
      score = 4;
    } else if (qLower && entry.categories.some((c) => c.includes(qLower))) {
      score = 5;
    }
    if (score < 99) {
      scored.push({ entry, score });
    }
  }

  scored.sort(
    (a, b) =>
      a.score - b.score ||
      a.entry.slug.length - b.entry.slug.length ||
      a.entry.slug.localeCompare(b.entry.slug)
  );
  return scored.slice(0, limit).map((s) => s.entry);
}
