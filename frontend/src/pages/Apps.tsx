import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AppWindow,
  ArrowUpDown,
  Box,
  Cloud,
  Code2,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Folder,
  Globe,
  HardDrive,
  Home,
  Layers,
  Lock,
  Mail,
  MessageSquare,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiRequest } from '../api';
import StickyPageHeader from '../components/StickyPageHeader';
import LoadingSpinner from '../components/LoadingSpinner';
import {
  buildAutoIconUrls,
  dashboardIconUrl,
  loadDashboardIconsCatalog,
  searchDashboardIcons,
  type DashboardIconEntry,
} from '../dashboardIcons';
import { useI18n } from '../i18n';
import type { AppTile, ProxyHost } from '../types';

const ICON_OPTIONS: { id: string; label: string; Icon: React.FC<{ className?: string }> }[] = [
  { id: 'app', label: 'App', Icon: AppWindow },
  { id: 'globe', label: 'Globe', Icon: Globe },
  { id: 'layers', label: 'Stack', Icon: Layers },
  { id: 'server', label: 'Server', Icon: Server },
  { id: 'activity', label: 'Monitor', Icon: Activity },
  { id: 'database', label: 'Database', Icon: Database },
  { id: 'shield', label: 'Security', Icon: Shield },
  { id: 'cloud', label: 'Cloud', Icon: Cloud },
  { id: 'folder', label: 'Files', Icon: Folder },
  { id: 'mail', label: 'Mail', Icon: Mail },
  { id: 'chat', label: 'Chat', Icon: MessageSquare },
  { id: 'code', label: 'Code', Icon: Code2 },
  { id: 'terminal', label: 'Terminal', Icon: Terminal },
  { id: 'docs', label: 'Docs', Icon: FileText },
  { id: 'home', label: 'Home', Icon: Home },
  { id: 'harddrive', label: 'Storage', Icon: HardDrive },
];

const ACCENT_OPTIONS: { id: string; box: string; swatch: string; ring: string }[] = [
  {
    id: 'sky',
    box: 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30',
    swatch: 'bg-sky-500',
    ring: 'ring-sky-300',
  },
  {
    id: 'emerald',
    box: 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30',
    swatch: 'bg-emerald-500',
    ring: 'ring-emerald-300',
  },
  {
    id: 'violet',
    box: 'bg-violet-500/15 text-violet-300 ring-1 ring-violet-500/30',
    swatch: 'bg-violet-500',
    ring: 'ring-violet-300',
  },
  {
    id: 'amber',
    box: 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30',
    swatch: 'bg-amber-500',
    ring: 'ring-amber-300',
  },
  {
    id: 'rose',
    box: 'bg-rose-500/15 text-rose-300 ring-1 ring-rose-500/30',
    swatch: 'bg-rose-500',
    ring: 'ring-rose-300',
  },
  {
    id: 'cyan',
    box: 'bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-500/30',
    swatch: 'bg-cyan-500',
    ring: 'ring-cyan-300',
  },
  {
    id: 'indigo',
    box: 'bg-indigo-500/15 text-indigo-300 ring-1 ring-indigo-500/30',
    swatch: 'bg-indigo-500',
    ring: 'ring-indigo-300',
  },
  {
    id: 'slate',
    box: 'bg-slate-700/40 text-slate-200 ring-1 ring-slate-600/50',
    swatch: 'bg-slate-500',
    ring: 'ring-slate-300',
  },
];

function getAccentStyle(accent: string) {
  return ACCENT_OPTIONS.find((a) => a.id === accent) ?? ACCENT_OPTIONS[0];
}

function TileIcon({
  iconUrl,
  autoUrls = [],
  iconName,
  accent,
  name,
  size = 'h-12 w-12',
}: {
  iconUrl: string;
  autoUrls?: string[];
  iconName: string;
  accent: string;
  name: string;
  size?: string;
}) {
  const candidates = iconUrl ? [iconUrl] : !iconName ? autoUrls : [];
  const candidateKey = candidates.join('|');
  const [candidateIdx, setCandidateIdx] = useState(0);

  useEffect(() => {
    setCandidateIdx(0);
  }, [candidateKey]);

  const accentStyle = getAccentStyle(accent);
  const iconEntry = ICON_OPTIONS.find((i) => i.id === iconName);
  const activeUrl = candidates[candidateIdx];

  if (activeUrl) {
    return (
      <div
        className={`flex ${size} shrink-0 items-center justify-center overflow-hidden rounded-xl bg-slate-950 p-1.5 ring-1 ring-slate-700/70`}
      >
        <img
          src={activeUrl}
          alt={name}
          loading="lazy"
          onError={() => setCandidateIdx((idx) => idx + 1)}
          className="h-full w-full rounded-lg object-contain"
        />
      </div>
    );
  }

  if (iconEntry) {
    const Icon = iconEntry.Icon;
    return (
      <div
        className={`flex ${size} shrink-0 items-center justify-center rounded-xl ${accentStyle.box}`}
      >
        <Icon className="h-6 w-6" />
      </div>
    );
  }

  const monogram = name.trim().slice(0, 2).toUpperCase() || 'AP';
  return (
    <div
      className={`flex ${size} shrink-0 items-center justify-center rounded-xl text-sm font-bold ${accentStyle.box}`}
    >
      {monogram}
    </div>
  );
}

function resizeImageToDataUrl(file: File, maxSize = 128): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read failed'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('image decode failed'));
      img.onload = () => {
        const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('canvas unavailable'));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        let dataUrl = canvas.toDataURL('image/webp', 0.88);
        if (!dataUrl.startsWith('data:image/webp;base64,') || dataUrl.length > 150_000) {
          dataUrl = canvas.toDataURL('image/png');
        }
        resolve(dataUrl);
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

interface EditFormState {
  tile_key: string | null; // null when creating a new custom tile
  default_name: string;
  default_url: string | null;
  is_custom: boolean;
  customized: boolean;
  display_name: string;
  description: string;
  category: string;
  proxy_host_id: string;
  url: string;
  icon_url: string;
  icon_name: string;
  accent: string;
  sort_order: number;
  hidden: boolean;
  admin_only: boolean;
}

type AppSortMode = 'default' | 'name_asc' | 'name_desc' | 'created_desc' | 'created_asc';
const APPS_SORT_STORAGE_KEY = 'stackydeck.apps.sort';
const VALID_APP_SORT_MODES: readonly AppSortMode[] = [
  'default',
  'name_asc',
  'name_desc',
  'created_desc',
  'created_asc',
];

function readSavedAppSortMode(): AppSortMode {
  try {
    const raw = window.localStorage.getItem(APPS_SORT_STORAGE_KEY);
    if (raw && (VALID_APP_SORT_MODES as readonly string[]).includes(raw)) {
      return raw as AppSortMode;
    }
  } catch {
    // ignore storage errors
  }
  return 'default';
}

export default function Apps({
  canManage = true,
  endpoint = '/api/apps',
  standalone = false,
  initialCategories = [],
}: {
  canManage?: boolean;
  endpoint?: string;
  standalone?: boolean;
  initialCategories?: string[];
}) {
  const { t } = useI18n();
  const [tiles, setTiles] = useState<AppTile[]>([]);
  const [proxyHosts, setProxyHosts] = useState<ProxyHost[]>([]);
  const [configuredCategories, setConfiguredCategories] = useState<string[]>(initialCategories);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [sortMode, setSortMode] = useState<AppSortMode>(() => readSavedAppSortMode());
  const [category, setCategory] = useState<string>('__all__');
  const [showHidden, setShowHidden] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [form, setForm] = useState<EditFormState | null>(null);
  const [addingCategory, setAddingCategory] = useState(false);
  const [newCategoryValue, setNewCategoryValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [modalErr, setModalErr] = useState<string | null>(null);
  const [iconCatalog, setIconCatalog] = useState<DashboardIconEntry[]>([]);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [iconSearch, setIconSearch] = useState('');
  const [iconSearchTouched, setIconSearchTouched] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const initialCategoriesKey = initialCategories.join('\0');
  useEffect(() => {
    if (initialCategories.length > 0) {
      setConfiguredCategories(initialCategories);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCategoriesKey]);

  useEffect(() => {
    let active = true;
    loadDashboardIconsCatalog().then((entries) => {
      if (!active) return;
      setIconCatalog(entries);
      setCatalogLoaded(true);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(APPS_SORT_STORAGE_KEY, sortMode);
    } catch {
      // ignore storage errors
    }
  }, [sortMode]);

  const loadData = async () => {
    setLoading(true);
    try {
      const [appsData, hostsData, catsData] = await Promise.all([
        apiRequest<AppTile[]>(endpoint, { cache: 'no-store' }),
        canManage
          ? apiRequest<ProxyHost[]>('/api/proxy/hosts').catch(() => [] as ProxyHost[])
          : Promise.resolve([] as ProxyHost[]),
        !standalone
          ? apiRequest<string[]>('/api/apps/categories', { cache: 'no-store' }).catch(
              () => null as string[] | null
            )
          : Promise.resolve(null as string[] | null),
      ]);
      setTiles(appsData);
      setProxyHosts(hostsData.filter((h) => !h.is_protected));
      if (Array.isArray(catsData)) {
        setConfiguredCategories(catsData);
      }
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [canManage, endpoint, standalone]);

  const availableCategories = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const c of configuredCategories) {
      const t = c.trim();
      if (!t) continue;
      const lower = t.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        ordered.push(t);
      }
    }
    const extras: string[] = [];
    for (const tile of tiles) {
      const t = tile.category.trim();
      if (!t) continue;
      const lower = t.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        extras.push(t);
      }
    }
    extras.sort((a, b) => a.localeCompare(b));
    return [...ordered, ...extras];
  }, [configuredCategories, tiles]);

  const hiddenCount = useMemo(() => tiles.filter((tile) => tile.hidden).length, [tiles]);

  const searchFilteredTiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tiles.filter((tile) => {
      if ((!canManage || !showHidden) && tile.hidden) return false;
      if (!q) return true;
      return (
        tile.display_name.toLowerCase().includes(q) ||
        tile.description.toLowerCase().includes(q) ||
        (tile.domain?.toLowerCase().includes(q) ?? false) ||
        (tile.stack_name?.toLowerCase().includes(q) ?? false) ||
        tile.category.toLowerCase().includes(q)
      );
    });
  }, [tiles, canManage, showHidden, search]);

  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>();
    let uncategorized = 0;
    for (const tile of searchFilteredTiles) {
      const cat = tile.category.trim();
      if (!cat) {
        uncategorized += 1;
      } else {
        const lower = cat.toLowerCase();
        map.set(lower, (map.get(lower) ?? 0) + 1);
      }
    }
    return { map, uncategorized };
  }, [searchFilteredTiles]);

  const filterCategories = useMemo(
    () =>
      availableCategories.filter(
        (cat) =>
          (categoryCounts.map.get(cat.toLowerCase()) ?? 0) > 0 ||
          cat.toLowerCase() === category.toLowerCase()
      ),
    [availableCategories, categoryCounts.map, category]
  );

  const filteredTiles = useMemo(() => {
    let list: AppTile[];
    if (category === '__all__') {
      list = searchFilteredTiles;
    } else if (category === '__uncategorized__') {
      list = searchFilteredTiles.filter((tile) => !tile.category.trim());
    } else {
      const targetLower = category.toLowerCase();
      list = searchFilteredTiles.filter(
        (tile) => tile.category.trim().toLowerCase() === targetLower
      );
    }
    if (sortMode === 'default') return list;
    const compareNameAsc = (a: AppTile, b: AppTile) =>
      a.display_name.localeCompare(b.display_name, undefined, { sensitivity: 'base' });
    return [...list].sort((a, b) => {
      if (sortMode === 'name_asc') return compareNameAsc(a, b);
      if (sortMode === 'name_desc') return compareNameAsc(b, a);
      if (sortMode === 'created_desc') {
        const diff = (b.created_at ?? 0) - (a.created_at ?? 0);
        return diff !== 0 ? diff : compareNameAsc(a, b);
      }
      const diff = (a.created_at ?? 0) - (b.created_at ?? 0);
      return diff !== 0 ? diff : compareNameAsc(a, b);
    });
  }, [searchFilteredTiles, category, sortMode]);

  const uncategorizedTiles = useMemo(
    () => filteredTiles.filter((tile) => !tile.category.trim()),
    [filteredTiles]
  );

  const categorizedSections = useMemo(() => {
    const sections: { name: string; tiles: AppTile[] }[] = [];
    for (const catName of availableCategories) {
      const lower = catName.toLowerCase();
      const matching = filteredTiles.filter((tile) => tile.category.trim().toLowerCase() === lower);
      if (matching.length > 0) {
        sections.push({ name: catName, tiles: matching });
      }
    }
    return sections;
  }, [availableCategories, filteredTiles]);

  const showSectionHeaders =
    categorizedSections.length > 0 ||
    (uncategorizedTiles.length > 0 &&
      (configuredCategories.length > 0 || category === '__uncategorized__'));

  const openCreateModal = () => {
    setModalErr(null);
    setIconSearch('');
    setIconSearchTouched(false);
    setAddingCategory(false);
    setNewCategoryValue('');
    setForm({
      tile_key: null,
      default_name: '',
      default_url: null,
      is_custom: true,
      customized: false,
      display_name: '',
      description: '',
      category: '',
      proxy_host_id: '',
      url: '',
      icon_url: '',
      icon_name: '',
      accent: 'violet',
      sort_order: 0,
      hidden: false,
      admin_only: false,
    });
  };

  const openEditModal = (tile: AppTile) => {
    setModalErr(null);
    setIconSearch(tile.display_name || tile.default_name);
    setIconSearchTouched(false);
    setAddingCategory(false);
    setNewCategoryValue('');
    setForm({
      tile_key: tile.tile_key,
      default_name: tile.default_name,
      default_url: tile.default_url,
      is_custom: tile.is_custom,
      customized: tile.customized,
      display_name: tile.customized ? tile.display_name : tile.default_name,
      description: tile.description,
      category: tile.category,
      proxy_host_id: tile.proxy_host_id != null ? String(tile.proxy_host_id) : '',
      url: tile.custom_url,
      icon_url: tile.icon_url,
      icon_name: tile.icon_name || '',
      accent: tile.accent || 'sky',
      sort_order: tile.sort_order ?? 0,
      hidden: tile.hidden,
      admin_only: Boolean(tile.admin_only),
    });
  };

  const handleUploadImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !form) return;
    setModalErr(null);
    try {
      const dataUrl = await resizeImageToDataUrl(file, 128);
      setForm((prev) => (prev ? { ...prev, icon_url: dataUrl } : prev));
    } catch {
      setModalErr(t('apps.modal.imageError'));
    }
  };

  const selectedProxyHost = useMemo(() => {
    if (!form?.proxy_host_id) return null;
    const id = Number(form.proxy_host_id);
    return proxyHosts.find((h) => h.id === id) ?? null;
  }, [form?.proxy_host_id, proxyHosts]);

  const faviconCandidate = useMemo(() => {
    const primary = selectedProxyHost?.domains?.[0];
    if (primary) {
      const scheme = selectedProxyHost.ssl_enabled && selectedProxyHost.cert_exists ? 'https' : 'http';
      return `${scheme}://${primary}/favicon.ico`;
    }
    if (form?.url && /^https?:\/\//i.test(form.url.trim())) {
      try {
        const u = new URL(form.url.trim());
        return `${u.origin}/favicon.ico`;
      } catch {
        return null;
      }
    }
    if (form?.default_url) {
      try {
        const u = new URL(form.default_url);
        return `${u.origin}/favicon.ico`;
      } catch {
        return null;
      }
    }
    return null;
  }, [selectedProxyHost, form?.url, form?.default_url]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setSaving(true);
    setModalErr(null);
    const effectiveCategory = (addingCategory ? newCategoryValue : form.category).trim();
    const payload = {
      display_name: form.display_name.trim(),
      description: form.description.trim(),
      category: effectiveCategory,
      proxy_host_id: form.proxy_host_id ? Number(form.proxy_host_id) : null,
      url: form.url.trim(),
      icon_url: form.icon_url.trim(),
      icon_name: form.icon_name.trim(),
      accent: form.accent,
      sort_order: Number(form.sort_order) || 0,
      hidden: form.hidden,
      admin_only: form.admin_only,
    };

    try {
      if (form.tile_key === null) {
        await apiRequest('/api/apps', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setFeedback({ type: 'ok', text: t('apps.created') });
      } else {
        await apiRequest(`/api/apps/${encodeURIComponent(form.tile_key)}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setFeedback({ type: 'ok', text: t('apps.saved') });
      }
      setForm(null);
      setAddingCategory(false);
      setNewCategoryValue('');
      await loadData();
    } catch (err: any) {
      setModalErr(err?.message || String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteOrReset = async () => {
    if (!form?.tile_key) return;
    const msg = form.is_custom
      ? t('apps.modal.confirmDelete', { name: form.display_name || form.tile_key })
      : t('apps.modal.confirmReset', { name: form.default_name || form.display_name });
    if (!window.confirm(msg)) return;
    setSaving(true);
    setModalErr(null);
    try {
      await apiRequest(`/api/apps/${encodeURIComponent(form.tile_key)}`, {
        method: 'DELETE',
      });
      setFeedback({
        type: 'ok',
        text: form.is_custom ? t('apps.deleted') : t('apps.reset'),
      });
      setForm(null);
      setAddingCategory(false);
      setNewCategoryValue('');
      await loadData();
    } catch (err: any) {
      setModalErr(err?.message || String(err));
    } finally {
      setSaving(false);
    }
  };

  const statusBadge = (tile: AppTile) => {
    if (!tile.status) return null;
    if (tile.status === 'running') {
      return (
        <span
          className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-400"
          title={t('apps.status.running', {
            running: tile.running_containers,
            total: tile.total_containers,
          })}
        >
          <span className="h-2 w-2 rounded-full bg-emerald-400" />
        </span>
      );
    }
    if (tile.status === 'partial') {
      return (
        <span
          className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-400"
          title={t('apps.status.partial', {
            running: tile.running_containers,
            total: tile.total_containers,
          })}
        >
          <span className="h-2 w-2 rounded-full bg-amber-400" />
        </span>
      );
    }
    return (
      <span
        className="inline-flex items-center gap-1 text-[10px] font-medium text-slate-500"
        title={tile.status === 'stopped' ? t('apps.status.stopped') : t('apps.status.inactive')}
      >
        <span className="h-2 w-2 rounded-full bg-slate-500" />
      </span>
    );
  };

  const renderTileCard = (tile: AppTile) => {
    const cardInner = (
      <div
        className={`group relative flex h-full flex-col justify-between gap-3 rounded-2xl border bg-slate-900/75 p-4 transition ${
          tile.hidden
            ? 'border-dashed border-slate-700 opacity-65'
            : 'border-slate-800 hover:border-sky-500/40 hover:bg-slate-900'
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <TileIcon
            iconUrl={tile.icon_url}
            autoUrls={buildAutoIconUrls(
              [tile.display_name, tile.stack_name, tile.domain?.split('.')[0]],
              iconCatalog
            )}
            iconName={tile.icon_name}
            accent={tile.accent}
            name={tile.display_name}
          />
          <div className="flex items-center gap-1.5">
            {statusBadge(tile)}
            {canManage && (
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openEditModal(tile);
                }}
                title={t('apps.editTile')}
                aria-label={t('apps.editTile')}
                className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-800 hover:text-white"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-white">
              {tile.display_name}
            </h3>
            {canManage && tile.admin_only && (
              <span
                title={t('apps.adminOnlyTooltip')}
                className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-amber-500/30"
              >
                <Shield className="h-2.5 w-2.5" />
                {t('apps.adminOnlyBadge')}
              </span>
            )}
            {tile.hidden && (
              <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                {t('apps.hiddenBadge')}
              </span>
            )}
          </div>
          {tile.description && (
            <p className="line-clamp-2 text-xs text-slate-400">{tile.description}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-2.5 text-[11px]">
          {tile.url ? (
            <span
              className={`inline-flex max-w-full items-center gap-1 truncate font-mono ${
                tile.url.startsWith('https://') ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {tile.url.startsWith('https://') ? (
                <Lock className="h-3 w-3 shrink-0" />
              ) : (
                <Globe className="h-3 w-3 shrink-0" />
              )}
              <span className="truncate">
                {tile.url.replace(/^https?:\/\//i, '').replace(/\/$/, '')}
              </span>
              <ExternalLink className="h-3 w-3 shrink-0 opacity-60 transition group-hover:opacity-100" />
            </span>
          ) : (
            <span className="text-slate-500">{t('apps.noProxyLink')}</span>
          )}

          <div className="flex items-center gap-1">
            {tile.category && (
              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                {tile.category}
              </span>
            )}
            {tile.stack_name && (
              <span
                className="inline-flex items-center gap-1 rounded bg-slate-800/80 px-1.5 py-0.5 text-[10px] text-slate-400"
                title={tile.stack_name}
              >
                <Box className="h-2.5 w-2.5" />
                {tile.stack_name}
              </span>
            )}
          </div>
        </div>
      </div>
    );

    if (tile.url) {
      return (
        <a
          key={tile.tile_key}
          href={tile.url}
          target="_blank"
          rel="noopener noreferrer"
          title={t('apps.tooltip.openApp', { name: tile.display_name, url: tile.url })}
          className="block rounded-2xl focus:outline-none focus:ring-2 focus:ring-sky-500/50"
        >
          {cardInner}
        </a>
      );
    }

    if (!canManage) {
      return (
        <div key={tile.tile_key} className="block rounded-2xl">
          {cardInner}
        </div>
      );
    }

    return (
      <div
        key={tile.tile_key}
        role="button"
        tabIndex={0}
        onClick={() => openEditModal(tile)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openEditModal(tile);
          }
        }}
        className="block cursor-pointer rounded-2xl focus:outline-none focus:ring-2 focus:ring-sky-500/50"
      >
        {cardInner}
      </div>
    );
  };

  return (
    <div className="space-y-5">
      <StickyPageHeader className="space-y-3" withDivider disabled={standalone}>
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
            <AppWindow className="h-5 w-5 text-sky-400" />
            {standalone ? t('homepage.title') : t('apps.title')}
          </h2>
          <p className="text-xs text-slate-400">
            {standalone ? t('homepage.subtitle') : t('apps.subtitle')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={loadData}
            title={t('common.refresh')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {canManage && (
            <button
              type="button"
              title={t('apps.tooltip.addApp')}
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('apps.addApp')}
            </button>
          )}
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('apps.searchPlaceholder')}
            className="w-full rounded-lg border border-slate-800 bg-slate-900 py-2 pl-8 pr-8 text-xs text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
          />
          {search && (
            <button
              type="button"
              title={t('common.close')}
              aria-label={t('common.close')}
              onClick={() => setSearch('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {filterCategories.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              title={t('apps.tooltip.filterCategory', { category: t('apps.allCategories') })}
              onClick={() => setCategory('__all__')}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                category === '__all__'
                  ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                  : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              }`}
            >
              <span>{t('apps.allCategories')}</span>
              <span className="font-mono text-[10px] opacity-75">{searchFilteredTiles.length}</span>
            </button>
            {(categoryCounts.uncategorized > 0 || category === '__uncategorized__') && (
              <button
                type="button"
                title={t('apps.tooltip.filterCategory', {
                  category: t('apps.uncategorizedSection'),
                })}
                onClick={() => setCategory('__uncategorized__')}
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                  category === '__uncategorized__'
                    ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                    : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`}
              >
                <span>{t('apps.uncategorizedSection')}</span>
                <span className="font-mono text-[10px] opacity-75">
                  {categoryCounts.uncategorized}
                </span>
              </button>
            )}
            {filterCategories.map((cat) => (
              <button
                key={cat}
                type="button"
                title={t('apps.tooltip.filterCategory', { category: cat })}
                onClick={() => setCategory(cat)}
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                  category.toLowerCase() === cat.toLowerCase()
                    ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                    : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`}
              >
                <span>{cat}</span>
                <span className="font-mono text-[10px] opacity-75">
                  {categoryCounts.map.get(cat.toLowerCase()) ?? 0}
                </span>
              </button>
            ))}
          </div>
        )}

        {canManage && hiddenCount > 0 && (
          <button
            type="button"
            title={
              showHidden ? t('apps.hideHidden') : t('apps.showHidden', { count: hiddenCount })
            }
            onClick={() => setShowHidden((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-300 hover:bg-slate-800"
          >
            {showHidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            {showHidden
              ? t('apps.hideHidden')
              : t('apps.showHidden', { count: hiddenCount })}
          </button>
        )}

        <div className="relative flex shrink-0 items-center sm:ml-auto">
          <ArrowUpDown className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-500" />
          <select
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value as AppSortMode)}
            aria-label={t('apps.sort.label')}
            title={t('apps.sort.tooltip')}
            className="cursor-pointer rounded-lg border border-slate-800 bg-slate-900 py-2 pl-8 pr-7 text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            <option value="default">{t('apps.sort.default')}</option>
            <option value="name_asc">{t('apps.sort.nameAsc')}</option>
            <option value="name_desc">{t('apps.sort.nameDesc')}</option>
            <option value="created_desc">{t('apps.sort.createdDesc')}</option>
            <option value="created_asc">{t('apps.sort.createdAsc')}</option>
          </select>
        </div>
      </div>
      </StickyPageHeader>

      {feedback && (
        <div
          className={`flex items-center justify-between gap-2 rounded-xl border p-3 text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
          }`}
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={() => setFeedback(null)}
            className="opacity-70 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Tiles Grid (grouped by category with Generic section at top) */}
      {loading && tiles.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/50">
          <LoadingSpinner />
        </div>
      ) : tiles.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-800 p-10 text-center">
          <Monitor className="h-8 w-8 text-slate-600" />
          <p className="max-w-md text-sm text-slate-400">{t('apps.empty')}</p>
          {canManage && (
            <button
              type="button"
              title={t('apps.tooltip.addApp')}
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('apps.addApp')}
            </button>
          )}
        </div>
      ) : filteredTiles.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 p-8 text-center text-sm text-slate-400">
          {t('apps.noMatches')}
        </div>
      ) : showSectionHeaders ? (
        <div className="space-y-6">
          {uncategorizedTiles.length > 0 && (
            <section className="space-y-3">
              <div className="flex items-center gap-2">
                <Layers className="h-3.5 w-3.5 text-slate-400" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  {t('apps.uncategorizedSection')}
                </h3>
                <span className="rounded-full bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                  {uncategorizedTiles.length}
                </span>
                <div className="h-px flex-1 bg-slate-800/80" />
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {uncategorizedTiles.map(renderTileCard)}
              </div>
            </section>
          )}
          {categorizedSections.map((section) => (
            <section key={section.name} className="space-y-3">
              <div className="flex items-center gap-2">
                <Folder className="h-3.5 w-3.5 text-sky-400" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  {section.name}
                </h3>
                <span className="rounded-full bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                  {section.tiles.length}
                </span>
                <div className="h-px flex-1 bg-slate-800/80" />
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {section.tiles.map(renderTileCard)}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {filteredTiles.map(renderTileCard)}
        </div>
      )}

      {/* Customize / Add Tile Modal */}
      {canManage && form && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={handleSave}
            className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-white">
                {form.tile_key === null ? t('apps.modal.createTitle') : t('apps.modal.editTitle')}
              </h3>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setForm(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
            {modalErr && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                {modalErr}
              </div>
            )}

            {/* Preview */}
            <div className="flex items-center gap-3 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
              <TileIcon
                iconUrl={form.icon_url}
                autoUrls={buildAutoIconUrls([form.display_name, form.default_name], iconCatalog)}
                iconName={form.icon_name}
                accent={form.accent}
                name={form.display_name || form.default_name || 'App'}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-white">
                  {form.display_name || form.default_name || t('apps.modal.namePlaceholder')}
                </div>
                <div className="truncate text-xs text-slate-400">
                  {form.url ||
                    (selectedProxyHost?.domains?.[0]
                      ? `${selectedProxyHost.ssl_enabled && selectedProxyHost.cert_exists ? 'https' : 'http'}://${selectedProxyHost.domains[0]}`
                      : form.default_url || t('apps.noProxyLink'))}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs text-slate-300">
                  {t('apps.modal.nameLabel')}
                </label>
                <input
                  required={form.tile_key === null}
                  maxLength={64}
                  value={form.display_name}
                  onChange={(e) => setForm({ ...form, display_name: e.target.value })}
                  placeholder={form.default_name || t('apps.modal.namePlaceholder')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs text-slate-300">
                  {t('apps.modal.descriptionLabel')}
                </label>
                <input
                  maxLength={160}
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder={t('apps.modal.descriptionPlaceholder')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {t('apps.modal.categoryLabel')}
                </label>
                {!addingCategory ? (
                  <select
                    value={form.category}
                    onChange={(e) => {
                      if (e.target.value === '__new__') {
                        setAddingCategory(true);
                        setNewCategoryValue('');
                      } else {
                        setForm({ ...form, category: e.target.value });
                      }
                    }}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                  >
                    <option value="">{t('apps.modal.categoryNone')}</option>
                    {availableCategories.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                    <option value="__new__">{t('apps.modal.categoryAddNew')}</option>
                  </select>
                ) : (
                  <div className="space-y-1">
                    <div className="flex gap-1.5">
                      <input
                        autoFocus
                        maxLength={32}
                        value={newCategoryValue}
                        onChange={(e) => setNewCategoryValue(e.target.value)}
                        placeholder={t('apps.modal.categoryNewPlaceholder')}
                        className="min-w-0 flex-1 rounded-lg border border-sky-500 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-400 focus:outline-none"
                      />
                      <button
                        type="button"
                        title={t('common.cancel')}
                        aria-label={t('common.cancel')}
                        onClick={() => {
                          setAddingCategory(false);
                          setNewCategoryValue('');
                        }}
                        className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 text-slate-300 hover:bg-slate-700"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-400">
                      {t('apps.modal.categoryNewHelp')}
                    </p>
                  </div>
                )}
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {t('apps.modal.sortOrderLabel')}
                </label>
                <input
                  type="number"
                  value={form.sort_order}
                  onChange={(e) => setForm({ ...form, sort_order: Number(e.target.value) })}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs text-slate-300">
                  {t('apps.modal.proxyLabel')}
                </label>
                <select
                  value={form.proxy_host_id}
                  onChange={(e) => setForm({ ...form, proxy_host_id: e.target.value })}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                >
                  <option value="">{t('apps.modal.proxyNone')}</option>
                  {proxyHosts.map((h) => {
                    const dom = h.domains[0] ?? h.forward_host;
                    const proto = h.ssl_enabled && h.cert_exists ? 'https' : 'http';
                    return (
                      <option key={h.id} value={h.id}>
                        {proto}://{dom} → {h.forward_host}:{h.forward_port}
                      </option>
                    );
                  })}
                </select>
              </div>

              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs text-slate-300">
                  {t('apps.modal.urlLabel')}
                </label>
                <input
                  type="url"
                  value={form.url}
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                  placeholder={form.default_url || 'https://app.example.com'}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-400">{t('apps.modal.urlHelp')}</p>
              </div>

              <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3 sm:col-span-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                    <Sparkles className="h-3.5 w-3.5 text-sky-400" />
                    {t('apps.modal.catalogTitle')}
                  </label>
                  <a
                    href="https://dashboardicons.com"
                    target="_blank"
                    rel="noreferrer"
                    title="https://dashboardicons.com"
                    className="inline-flex items-center gap-1 text-[10px] text-sky-400 hover:underline"
                  >
                    dashboardicons.com
                    <ExternalLink className="h-2.5 w-2.5" />
                  </a>
                </div>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                  <input
                    value={
                      iconSearchTouched
                        ? iconSearch
                        : iconSearch || form.display_name || form.default_name
                    }
                    onChange={(e) => {
                      setIconSearchTouched(true);
                      setIconSearch(e.target.value);
                    }}
                    placeholder={t('apps.modal.catalogSearch')}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 py-1.5 pl-8 pr-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                  />
                </div>
                {!catalogLoaded ? (
                  <p className="text-[11px] text-slate-500">{t('apps.modal.catalogLoading')}</p>
                ) : (() => {
                  const effectiveQuery = iconSearchTouched
                    ? iconSearch
                    : iconSearch || form.display_name || form.default_name;
                  const matches = searchDashboardIcons(iconCatalog, effectiveQuery, 16);
                  if (matches.length === 0) {
                    return (
                      <p className="text-[11px] text-slate-500">{t('apps.modal.catalogEmpty')}</p>
                    );
                  }
                  return (
                    <div className="grid grid-cols-6 gap-1.5 sm:grid-cols-8">
                      {matches.map((entry) => {
                        const url = dashboardIconUrl(entry.preferredSlug);
                        const selected = form.icon_url === url;
                        return (
                          <button
                            key={entry.slug}
                            type="button"
                            onClick={() => setForm({ ...form, icon_url: url, icon_name: '' })}
                            title={entry.slug}
                            className={`flex h-10 items-center justify-center rounded-lg border bg-slate-900 p-1.5 transition ${
                              selected
                                ? 'border-sky-400 bg-sky-500/20 ring-1 ring-sky-400/50'
                                : 'border-slate-800 hover:border-slate-600'
                            }`}
                          >
                            <img
                              src={url}
                              alt={entry.slug}
                              loading="lazy"
                              className="h-full w-full object-contain"
                            />
                          </button>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>

              <div className="space-y-2 sm:col-span-2">
                <label className="block text-xs text-slate-300">
                  {t('apps.modal.iconUrlLabel')}
                </label>
                <div className="flex flex-wrap gap-2">
                  <input
                    value={form.icon_url}
                    onChange={(e) => setForm({ ...form, icon_url: e.target.value })}
                    placeholder={t('apps.modal.iconUrlPlaceholder')}
                    className="min-w-[180px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    onChange={handleUploadImage}
                    className="hidden"
                  />
                  <button
                    type="button"
                    title={t('apps.modal.uploadImage')}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-2 text-xs text-slate-200 hover:bg-slate-700"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {t('apps.modal.uploadImage')}
                  </button>
                  {faviconCandidate && (
                    <button
                      type="button"
                      title={t('apps.modal.useFavicon')}
                      onClick={() => setForm({ ...form, icon_url: faviconCandidate })}
                      className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-2 text-xs text-sky-300 hover:bg-sky-500/20"
                    >
                      {t('apps.modal.useFavicon')}
                    </button>
                  )}
                  {form.icon_url && (
                    <button
                      type="button"
                      title={t('apps.modal.clearImage')}
                      onClick={() => setForm({ ...form, icon_url: '' })}
                      className="rounded-lg border border-slate-700 px-2.5 py-2 text-xs text-slate-400 hover:text-white"
                    >
                      {t('apps.modal.clearImage')}
                    </button>
                  )}
                </div>
              </div>

              <div className="sm:col-span-2">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="text-xs text-slate-300">
                    {t('apps.modal.iconPickerLabel')}
                  </label>
                  <button
                    type="button"
                    title={t('apps.modal.autoIcon')}
                    onClick={() => setForm({ ...form, icon_url: '', icon_name: '' })}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-medium transition ${
                      !form.icon_url && !form.icon_name
                        ? 'border-sky-400 bg-sky-500/20 text-sky-300'
                        : 'border-slate-700 bg-slate-950 text-slate-400 hover:text-white'
                    }`}
                  >
                    <Sparkles className="h-3 w-3" />
                    {t('apps.modal.autoIcon')}
                  </button>
                </div>
                <div className="grid grid-cols-8 gap-1.5">
                  {ICON_OPTIONS.map(({ id, label, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setForm({ ...form, icon_name: id })}
                      title={label}
                      className={`flex h-9 items-center justify-center rounded-lg border transition ${
                        form.icon_name === id
                          ? 'border-sky-400 bg-sky-500/20 text-sky-300'
                          : 'border-slate-800 bg-slate-950 text-slate-400 hover:border-slate-600 hover:text-white'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                    </button>
                  ))}
                </div>
              </div>

              <div className="sm:col-span-2">
                <label className="mb-1.5 block text-xs text-slate-300">
                  {t('apps.modal.accentLabel')}
                </label>
                <div className="flex flex-wrap gap-2">
                  {ACCENT_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      title={t('apps.tooltip.accentColor', { color: opt.id })}
                      onClick={() => setForm({ ...form, accent: opt.id })}
                      aria-label={opt.id}
                      className={`h-7 w-7 rounded-full transition ${opt.swatch} ${
                        form.accent === opt.id
                          ? `ring-2 ring-offset-2 ring-offset-slate-900 ${opt.ring}`
                          : 'opacity-70 hover:opacity-100'
                      }`}
                    />
                  ))}
                </div>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs hover:border-slate-700 sm:col-span-2">
                <input
                  type="checkbox"
                  checked={form.admin_only}
                  onChange={(e) => setForm({ ...form, admin_only: e.target.checked })}
                  className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
                />
                <div>
                  <div className="font-medium text-slate-200">
                    {t('apps.modal.adminOnlyLabel')}
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-400">
                    {t('apps.modal.adminOnlyHelp')}
                  </p>
                </div>
              </label>

              {form.tile_key !== null && (
                <label className="flex items-center gap-2 text-xs text-slate-300 sm:col-span-2">
                  <input
                    type="checkbox"
                    checked={form.hidden}
                    onChange={(e) => setForm({ ...form, hidden: e.target.checked })}
                    className="rounded border-slate-600 bg-slate-950"
                  />
                  {t('apps.modal.hideTile')}
                </label>
              )}
            </div>

            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 px-5 py-3">
              <div>
                {form.tile_key !== null && (form.is_custom || form.customized) && (
                  <button
                    type="button"
                    disabled={saving}
                    title={form.is_custom ? t('apps.modal.deleteTile') : t('apps.modal.resetDefaults')}
                    onClick={handleDeleteOrReset}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${
                      form.is_custom
                        ? 'bg-rose-600/20 text-rose-300 hover:bg-rose-600/30'
                        : 'border border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {form.is_custom ? (
                      <>
                        <Trash2 className="h-3.5 w-3.5" />
                        {t('apps.modal.deleteTile')}
                      </>
                    ) : (
                      <>
                        <RotateCcw className="h-3.5 w-3.5" />
                        {t('apps.modal.resetDefaults')}
                      </>
                    )}
                  </button>
                )}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  title={t('common.cancel')}
                  onClick={() => setForm(null)}
                  className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  title={t('common.save')}
                  className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  {t('common.save')}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
