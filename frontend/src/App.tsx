import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  ArrowUpRight,
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  AppWindow,
  LayoutDashboard,
  Layers,
  Box,
  Globe,
  Home,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  RefreshCw,
  RotateCcw,
  Settings as SettingsIcon,
  Shield,
  SlidersHorizontal,
  Sun,
  X,
} from 'lucide-react';
import { AUTH_REQUIRED_EVENT, apiRequest } from './api';
import { SUPPORTED_LOCALES, useI18n, type Locale } from './i18n';
import { useTheme, type ThemeMode } from './theme';
import type { AuthStatus, RollbackVersionsResponse, UpdateInfo } from './types';
import Dashboard from './pages/Dashboard';
import Apps from './pages/Apps';
import Stacks from './pages/Stacks';
import Containers from './pages/Containers';
import Proxy from './pages/Proxy';
import Security from './pages/Security';
import Settings from './pages/Settings';

type Page = 'dashboard' | 'apps' | 'stacks' | 'containers' | 'proxy' | 'security' | 'settings';

const ALL_PAGES: readonly Page[] = [
  'dashboard',
  'apps',
  'containers',
  'stacks',
  'proxy',
  'security',
  'settings',
];
const USER_PAGES: readonly Page[] = ['dashboard', 'apps', 'settings'];

function resolveDefaultPage(raw: string | undefined | null, isAdmin: boolean): Page {
  const allowed = isAdmin ? ALL_PAGES : USER_PAGES;
  if (raw && (allowed as readonly string[]).includes(raw)) {
    return raw as Page;
  }
  return 'dashboard';
}

function PasswordInput({
  value,
  onChange,
  placeholder,
  required = true,
  autoComplete,
  className = 'w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 pr-10 text-sm text-white focus:border-sky-500 focus:outline-none',
}: {
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  placeholder?: string;
  required?: boolean;
  autoComplete?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  const label = visible ? t('shell.auth.hidePassword') : t('shell.auth.showPassword');
  return (
    <div className="relative">
      <input
        required={required}
        type={visible ? 'text' : 'password'}
        autoComplete={autoComplete}
        placeholder={placeholder}
        value={value}
        onChange={onChange}
        className={className}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={label}
        title={label}
        className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-400 hover:text-slate-200"
      >
        {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
      </button>
    </div>
  );
}

function ThemeToggle() {
  const { mode, setMode } = useTheme();
  const { t } = useI18n();
  const options: { id: ThemeMode; label: string; title: string; icon: React.ReactNode }[] = [
    {
      id: 'light',
      label: t('theme.light'),
      title: t('theme.tooltip.light'),
      icon: <Sun className="h-3 w-3" />,
    },
    {
      id: 'dark',
      label: t('theme.dark'),
      title: t('theme.tooltip.dark'),
      icon: <Moon className="h-3 w-3" />,
    },
    {
      id: 'auto',
      label: t('theme.auto'),
      title: t('theme.tooltip.auto'),
      icon: <Monitor className="h-3 w-3" />,
    },
  ];
  return (
    <div
      className="inline-flex rounded-md border border-slate-700/80 bg-slate-950/70 p-0.5 text-[11px]"
      role="group"
      aria-label={t('theme.label')}
    >
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          onClick={() => setMode(opt.id)}
          title={opt.title}
          aria-label={opt.label}
          aria-pressed={mode === opt.id}
          className={`rounded p-1 transition ${
            mode === opt.id
              ? 'bg-sky-500/25 text-sky-300'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          {opt.icon}
        </button>
      ))}
    </div>
  );
}

function LangToggle() {
  const { locale, setLocale, t } = useI18n();
  return (
    <select
      value={locale}
      onChange={(e) => setLocale(e.target.value as Locale)}
      title={t('shell.lang.switchTo')}
      aria-label={t('shell.lang.switchTo')}
      className="cursor-pointer rounded-md border border-slate-700/80 bg-slate-950/70 px-1.5 py-1 text-[11px] font-semibold text-sky-300 focus:border-sky-500 focus:outline-none"
    >
      {SUPPORTED_LOCALES.map((lang) => (
        <option key={lang.code} value={lang.code} className="bg-slate-900 text-slate-100">
          {lang.shortLabel}
        </option>
      ))}
    </select>
  );
}

export default function App() {
  const { t } = useI18n();
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [page, setPage] = useState<Page>('dashboard');
  const [pageRefreshKey, setPageRefreshKey] = useState(0);
  const initialPageAppliedRef = useRef(false);
  const mainRef = useRef<HTMLElement>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [authErr, setAuthErr] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [showPwdModal, setShowPwdModal] = useState(false);
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [pwdBusy, setPwdBusy] = useState(false);
  const [pwdMsg, setPwdMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [updatePhase, setUpdatePhase] = useState<'idle' | 'applying' | 'restarting' | 'error'>(
    'idle'
  );
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [rollbackData, setRollbackData] = useState<RollbackVersionsResponse | null>(null);
  const [loadingRollback, setLoadingRollback] = useState(false);
  const [selectedRollbackVersion, setSelectedRollbackVersion] = useState('');
  const [activeUpdateTarget, setActiveUpdateTarget] = useState<string | null>(null);

  const UPDATE_CMD = 'cd /opt/stackydeck && ./install.sh --update';
  const isUpdating = updatePhase === 'applying' || updatePhase === 'restarting';

  const loadRollbackVersions = async (force = false) => {
    setLoadingRollback(true);
    try {
      const data = await apiRequest<RollbackVersionsResponse>(
        `/api/system/update/versions${force ? '?force=true' : ''}`,
        { cache: 'no-store' }
      );
      setRollbackData(data);
      setSelectedRollbackVersion((prev) =>
        prev && data.versions.some((v) => v.version === prev)
          ? prev
          : data.versions[0]?.version ?? ''
      );
    } catch {
      setRollbackData(null);
    } finally {
      setLoadingRollback(false);
    }
  };

  useEffect(() => {
    if (auth?.authenticated && auth.role !== 'user' && showUpdateModal) {
      loadRollbackVersions(false);
    }
  }, [auth?.authenticated, auth?.role, showUpdateModal]);

  const checkUpdate = async (force = false) => {
    setCheckingUpdate(true);
    try {
      const info = await apiRequest<UpdateInfo>(
        `/api/system/update${force ? '?force=true' : ''}`,
        { cache: 'no-store' }
      );
      setUpdateInfo(info);
      if (force) {
        if (info.update_available) {
          setUpdateDismissed(false);
        } else if (info.error) {
          setShowUpdateModal(true);
        }
      }
    } catch (err: any) {
      if (force) {
        setUpdateInfo((prev) => ({
          current_version: prev?.current_version ?? auth?.version ?? '0.0.0',
          latest_version: prev?.latest_version ?? null,
          update_available: prev?.update_available ?? false,
          release_url: prev?.release_url ?? null,
          release_name: prev?.release_name ?? null,
          published_at: prev?.published_at ?? null,
          checked_at: Math.floor(Date.now() / 1000),
          error: err?.message || 'Update check failed.',
        }));
        setShowUpdateModal(true);
      }
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleCopyUpdateCmd = async () => {
    const cmd =
      updateInfo?.update_available && updateInfo.latest_is_prerelease && updateInfo.latest_version
        ? `STACKYDECK_IMAGE=ghcr.io/abobier/stackydeck:${updateInfo.latest_version} docker compose up -d`
        : UPDATE_CMD;
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleApplyUpdate = async (targetVersion?: string) => {
    if (isUpdating) return;
    const isRollback = Boolean(targetVersion);
    if (!isRollback && !updateInfo?.latest_version) return;
    const effectiveTarget = targetVersion || updateInfo?.latest_version || '';
    const confirmed = window.confirm(
      isRollback
        ? t('shell.update.confirmRollback', {
            from: `v${updateInfo?.current_version ?? auth?.version ?? ''}`,
            to: `v${effectiveTarget}`,
          })
        : t('shell.update.confirmApply', { version: `v${effectiveTarget}` })
    );
    if (!confirmed) return;

    const prevVersion = updateInfo?.current_version ?? auth?.version ?? '';
    setShowUpdateModal(true);
    setUpdateError(null);
    setActiveUpdateTarget(effectiveTarget);
    setUpdatePhase('applying');

    try {
      await apiRequest('/api/system/update/apply', {
        method: 'POST',
        body: isRollback ? JSON.stringify({ target_version: targetVersion }) : undefined,
      });
    } catch (err: any) {
      setUpdatePhase('error');
      setUpdateError(err?.message || t('shell.update.applyFailed'));
      return;
    }

    setUpdatePhase('restarting');
    await new Promise((resolve) => setTimeout(resolve, 4000));

    let sawDisconnect = false;
    for (let attempt = 0; attempt < 35; attempt++) {
      try {
        const res = await fetch('/api/system/update?force=true', {
          credentials: 'include',
          cache: 'no-store',
        });
        if (res.status === 401) {
          window.location.reload();
          return;
        }
        if (!res.ok) {
          sawDisconnect = true;
        } else {
          const info: UpdateInfo = await res.json();
          if ((info.current_version && info.current_version !== prevVersion) || sawDisconnect) {
            window.location.reload();
            return;
          }
        }
      } catch {
        sawDisconnect = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    setUpdatePhase('error');
    setUpdateError(t('shell.update.timeout'));
  };

  const checkAuth = async () => {
    try {
      const s = await apiRequest<AuthStatus>('/api/auth/status');
      setAuth(s);
      if (s.default_username) {
        setUsername((prev) => prev || s.default_username || '');
      }
    } catch {
      setAuth({ initialized: false, authenticated: false, username: null });
    }
  };

  useEffect(() => {
    checkAuth();
  }, []);

  const isSuperAdmin = auth?.role === 'superadmin';
  const isAdmin = auth?.role === 'admin' || isSuperAdmin;
  const effectiveDefaultPage = resolveDefaultPage(auth?.default_page, isAdmin);

  useEffect(() => {
    if (auth?.authenticated && !auth.homepage_mode && !auth.not_found_mode) {
      if (!initialPageAppliedRef.current) {
        initialPageAppliedRef.current = true;
        setPage(resolveDefaultPage(auth.default_page, isAdmin));
      }
    } else if (auth && !auth.authenticated) {
      initialPageAppliedRef.current = false;
    }
  }, [auth?.authenticated, auth?.default_page, auth?.homepage_mode, auth?.not_found_mode, isAdmin]);

  useEffect(() => {
    const handleAuthRequired = () => {
      setShowUpdateModal(false);
      setShowPwdModal(false);
      setAuth((prev) => ({
        initialized: prev?.initialized ?? true,
        authenticated: false,
        username: null,
        role: null,
        default_username: prev?.default_username ?? null,
        base_domain: null,
        ssl_email: null,
        version: prev?.version,
      }));
      setPassword('');
      setAuthErr(null);
      checkAuth();
    };
    window.addEventListener(AUTH_REQUIRED_EVENT, handleAuthRequired);
    return () => {
      window.removeEventListener(AUTH_REQUIRED_EVENT, handleAuthRequired);
    };
  }, []);

  useEffect(() => {
    if (
      auth?.authenticated &&
      !isAdmin &&
      page !== 'dashboard' &&
      page !== 'apps' &&
      page !== 'settings'
    ) {
      setPage('dashboard');
    }
  }, [auth?.authenticated, isAdmin, page]);

  useEffect(() => {
    if (!auth?.authenticated || !isAdmin || auth.homepage_mode) return;

    checkUpdate(false);

    const CHECK_INTERVAL_MS = 5 * 60 * 1000;
    const interval = window.setInterval(() => {
      if (!document.hidden) {
        checkUpdate(false);
      }
    }, CHECK_INTERVAL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        checkUpdate(false);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [auth?.authenticated, isAdmin, auth?.homepage_mode]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!auth) return;
    setSubmitting(true);
    setAuthErr(null);
    const endpoint = auth.initialized ? '/api/auth/login' : '/api/auth/setup';
    try {
      await apiRequest(endpoint, {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      setPassword('');
      await checkAuth();
    } catch (err: any) {
      setAuthErr(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogout = async () => {
    setShowPwdModal(false);
    initialPageAppliedRef.current = false;
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setUpdateInfo(null);
    await checkAuth();
  };

  const handleBrandClick = () => {
    setPage(effectiveDefaultPage);
    setPageRefreshKey((k) => k + 1);
    mainRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openPwdModal = () => {
    setNewPwd('');
    setConfirmPwd('');
    setPwdMsg(null);
    setShowPwdModal(true);
  };

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdMsg(null);
    if (newPwd.length < 8) {
      setPwdMsg({ type: 'err', text: t('shell.auth.passwordTooShort') });
      return;
    }
    if (newPwd !== confirmPwd) {
      setPwdMsg({ type: 'err', text: t('shell.auth.passwordMismatch') });
      return;
    }
    setPwdBusy(true);
    try {
      await apiRequest('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ new_password: newPwd, confirm_password: confirmPwd }),
      });
      setNewPwd('');
      setConfirmPwd('');
      setPwdMsg(null);
      setShowPwdModal(false);
      await checkAuth();
    } catch (err: any) {
      setPwdMsg({ type: 'err', text: err?.message || String(err) });
    } finally {
      setPwdBusy(false);
    }
  };

  if (!auth) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-slate-400">
        {t('shell.loading')}
      </div>
    );
  }

  if (auth.not_found_mode) {
    return (
      <div className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
        <header className="flex items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2 text-slate-400">
            <img src="/favicon.svg" alt="StackyDeck" className="h-6 w-6 rounded-md opacity-80" />
            <span className="text-xs font-semibold tracking-wide">StackyDeck</span>
          </div>
          <div className="flex items-center gap-1.5">
            <ThemeToggle />
            <LangToggle />
          </div>
        </header>
        <main className="flex flex-1 items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/80 p-8 text-center shadow-2xl">
            <div className="mx-auto mb-4 inline-flex items-center gap-2 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5" />
              {t('notFound.badge')}
            </div>
            <div className="font-mono text-6xl font-extrabold tracking-tight text-white">404</div>
            <h1 className="mt-3 text-xl font-bold text-white">
              {auth.not_found_title || t('notFound.defaultTitle')}
            </h1>
            <p className="mt-2 whitespace-pre-line text-sm leading-relaxed text-slate-400">
              {auth.not_found_message || t('notFound.defaultMessage')}
            </p>
          </div>
        </main>
      </div>
    );
  }

  if (auth.homepage_mode && (!auth.homepage_require_auth || auth.authenticated)) {
    return (
      <div className="flex min-h-screen flex-col bg-slate-950">
        <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-900/90 backdrop-blur-md">
          <div className="mx-auto flex w-full max-w-7xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <div className="flex min-w-0 items-center gap-2.5">
              <img src="/favicon.svg" alt="StackyDeck" className="h-8 w-8 shrink-0 rounded-lg" />
              <div className="min-w-0">
                <div className="truncate text-sm font-bold text-white">
                  {auth.homepage_server_name || 'StackyDeck'}
                </div>
                <div className="truncate text-[11px] text-slate-400">{t('homepage.title')}</div>
              </div>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1.5">
              {auth.authenticated && (
                <div className="flex items-center gap-1.5">
                  <span className="max-w-[180px] truncate text-xs font-medium text-slate-300">
                    {auth.username}
                  </span>
                  <button
                    type="button"
                    onClick={handleLogout}
                    title={t('shell.auth.logout')}
                    aria-label={t('shell.auth.logout')}
                    className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-rose-400"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <ThemeToggle />
                <LangToggle />
                {auth.homepage_deck_url && (
                  <a
                    href={auth.homepage_deck_url}
                    title={t('homepage.tooltip.openDeck', { url: auth.homepage_deck_url })}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-sm shadow-sky-950/40 transition hover:bg-sky-500"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('homepage.openDeck')}</span>
                    <ArrowUpRight className="h-3 w-3 shrink-0 opacity-80" />
                  </a>
                )}
              </div>
            </div>
          </div>
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 p-4 sm:p-6">
          <Apps
            canManage={false}
            endpoint="/api/homepage/apps"
            standalone
            initialCategories={auth.app_categories ?? []}
          />
        </main>
      </div>
    );
  }

  if (!auth.authenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 p-4">
        <form
          onSubmit={handleAuthSubmit}
          className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900/90 p-6 shadow-2xl"
        >
          <div className="mb-6 flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <img src="/favicon.svg" alt="StackyDeck" className="h-10 w-10 rounded-xl shadow-lg" />
              <div>
                <h1 className="text-lg font-bold text-white">StackyDeck</h1>
                <p className="text-xs text-slate-400">
                  {auth.homepage_mode
                    ? t('homepage.loginSubtitle')
                    : auth.initialized
                      ? auth.login_hostname
                        ? `${t('shell.auth.loginSubtitle')} (${auth.login_hostname})`
                        : t('shell.auth.loginSubtitle')
                      : t('shell.auth.setupSubtitle')}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <ThemeToggle />
              <LangToggle />
            </div>
          </div>

          {authErr && (
            <div className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
              {authErr}
            </div>
          )}

          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                {auth.initialized ? t('shell.auth.username') : t('shell.auth.setupEmailLabel')}
              </label>
              <input
                required
                type={auth.initialized ? 'text' : 'email'}
                autoComplete="username"
                placeholder={
                  auth.initialized
                    ? t('shell.auth.usernamePlaceholder')
                    : t('shell.auth.setupEmailPlaceholder')
                }
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
              />
              {!auth.initialized && (
                <p className="mt-1 text-[11px] text-slate-400">
                  {t('shell.auth.setupEmailHelp')}
                </p>
              )}
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                {auth.initialized ? t('shell.auth.password') : t('shell.auth.passwordMin')}
              </label>
              <PasswordInput
                autoComplete={auth.initialized ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            title={auth.initialized ? t('shell.auth.signIn') : t('shell.auth.initialize')}
            className="mt-5 w-full rounded-lg bg-sky-600 py-2.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {auth.initialized ? t('shell.auth.signIn') : t('shell.auth.initialize')}
          </button>
        </form>
      </div>
    );
  }

  const primaryNavItems: { id: Page; label: string; icon: React.ReactNode }[] = [
    { id: 'dashboard', label: t('shell.nav.dashboard'), icon: <LayoutDashboard className="h-4 w-4" /> },
    { id: 'apps', label: t('shell.nav.apps'), icon: <AppWindow className="h-4 w-4" /> },
    ...(isAdmin
      ? [{ id: 'containers' as Page, label: t('shell.nav.containers'), icon: <Box className="h-4 w-4" /> }]
      : []),
  ];
  const adminNavItems: { id: Page; label: string; icon: React.ReactNode }[] = isAdmin
    ? [
        { id: 'stacks', label: t('shell.nav.stacks'), icon: <Layers className="h-4 w-4" /> },
        { id: 'proxy', label: t('shell.nav.proxy'), icon: <Globe className="h-4 w-4" /> },
        { id: 'security', label: t('shell.nav.security'), icon: <Shield className="h-4 w-4" /> },
      ]
    : [];
  const navItems = [...primaryNavItems, ...adminNavItems];

  const currentVersion = updateInfo?.current_version ?? auth.version;
  const isPrereleaseVersion = (version?: string | null): boolean => {
    if (!version) return false;
    const trimmed = version.trim().replace(/^v/i, '');
    if (trimmed.includes('-')) return true;
    const parts = trimmed.split('.');
    const patch = Number.parseInt(parts[2] ?? '0', 10);
    return Number.isFinite(patch) && patch > 0;
  };
  const currentIsPrerelease = Boolean(
    updateInfo?.current_is_prerelease ?? auth.is_prerelease ?? isPrereleaseVersion(currentVersion)
  );
  const latestIsPrerelease = Boolean(
    updateInfo?.latest_is_prerelease ?? isPrereleaseVersion(updateInfo?.latest_version)
  );
  const updatePillIsPrerelease = Boolean(
    updateInfo?.update_available ? latestIsPrerelease : currentIsPrerelease
  );
  const updatePillTitle =
    updateInfo?.update_available && latestIsPrerelease
      ? `${t('tooltip.openUpdates')} (${t('shell.update.prereleaseBadge')})`
      : t('tooltip.openUpdates');
  const manualUpdateCmd =
    updateInfo?.update_available && latestIsPrerelease && updateInfo.latest_version
      ? `STACKYDECK_IMAGE=ghcr.io/abobier/stackydeck:${updateInfo.latest_version} docker compose up -d`
      : UPDATE_CMD;

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 md:h-screen md:flex-row md:overflow-hidden">
      {/* Sidebar (desktop/tablet) + Sticky Top Bar (mobile) */}
      <aside className="sticky top-0 z-30 flex w-full shrink-0 flex-col border-b border-slate-800 bg-slate-900/95 backdrop-blur-md md:static md:h-screen md:w-56 md:border-b-0 md:border-r md:bg-slate-900/60 md:backdrop-blur-none lg:w-60">
        <div className="flex items-center justify-between gap-2.5 border-b border-slate-800 px-3.5 py-2.5 md:px-5 md:py-4">
          <button
            type="button"
            title={t('tooltip.goDefaultPage', {
              page: t(`shell.nav.${effectiveDefaultPage}`),
            })}
            onClick={handleBrandClick}
            className="flex items-center gap-2.5 rounded-lg text-left transition hover:opacity-90 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
          >
            <img src="/favicon.svg" alt="StackyDeck" className="h-8 w-8 rounded-lg" />
            <div>
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-bold text-white">StackyDeck</span>
                {currentIsPrerelease && (
                  <span
                    title={t('shell.update.prereleaseInstalledTooltip', {
                      version: currentVersion ? `v${currentVersion}` : '',
                    })}
                    className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-amber-300 ring-1 ring-amber-500/40"
                  >
                    {t('shell.update.prereleaseShort')}
                  </span>
                )}
              </div>
              <div className="text-[11px] text-slate-400">{t('shell.subtitle')}</div>
            </div>
          </button>
          <div className="flex items-center gap-1.5 md:hidden">
            {isAdmin && currentVersion && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  title={updatePillTitle}
                  onClick={() => setShowUpdateModal(true)}
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold transition ${
                    updateInfo?.update_available && !latestIsPrerelease
                      ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40'
                      : updatePillIsPrerelease
                        ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                        : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {updateInfo?.update_available && <ArrowUpCircle className="h-3 w-3 shrink-0" />}
                  <span>
                    {updateInfo?.update_available && updateInfo.latest_version
                      ? `v${updateInfo.latest_version}`
                      : `v${currentVersion}`}
                  </span>
                  {updatePillIsPrerelease && (
                    <span className="shrink-0 rounded bg-amber-500/25 px-1 py-px text-[9px] font-bold uppercase text-amber-200">
                      {t('shell.update.prereleaseShort')}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  disabled={checkingUpdate}
                  onClick={() => checkUpdate(true)}
                  title={t('shell.update.checkNow')}
                  aria-label={t('shell.update.checkNow')}
                  className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-sky-300 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${checkingUpdate ? 'animate-spin' : ''}`} />
                </button>
              </div>
            )}
            <ThemeToggle />
            <LangToggle />
            {auth.homepage_url && (
              <a
                href={auth.homepage_url}
                title={t('shell.tooltip.openHome', { url: auth.homepage_url })}
                className="inline-flex shrink-0 items-center gap-1 rounded-md bg-sky-600 px-2 py-1 text-[11px] font-semibold text-white shadow-sm shadow-sky-950/40 transition hover:bg-sky-500"
              >
                <Home className="h-3 w-3 shrink-0" />
                <span>{t('shell.openHome')}</span>
                <ArrowUpRight className="h-3 w-3 shrink-0 opacity-80" />
              </a>
            )}
            <button
              onClick={() => setPage('settings')}
              title={t('shell.nav.settings')}
              className={`rounded-md p-1.5 transition ${
                page === 'settings'
                  ? 'bg-sky-500/20 text-sky-300'
                  : 'text-slate-400 hover:bg-slate-800 hover:text-white'
              }`}
            >
              <SettingsIcon className="h-4 w-4" />
            </button>
            <button
              onClick={handleLogout}
              title={t('shell.auth.logout')}
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-rose-400"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>

        <nav className="hidden flex-1 flex-col gap-1 overflow-y-auto p-3 md:flex">
          {primaryNavItems.map((item) => (
            <button
              key={item.id}
              type="button"
              title={item.label}
              onClick={() => setPage(item.id)}
              className={`flex items-center gap-2.5 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition ${
                page === item.id
                  ? 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30'
                  : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
              }`}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
          {adminNavItems.length > 0 && (
            <div className="my-2 border-t border-slate-800/90 pt-3">
              <div className="mb-1.5 px-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {t('shell.nav.sectionAdmin')}
              </div>
              <div className="flex flex-col gap-1">
                {adminNavItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    title={item.label}
                    onClick={() => setPage(item.id)}
                    className={`flex items-center gap-2.5 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition ${
                      page === item.id
                        ? 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30'
                        : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
                    }`}
                  >
                    {item.icon}
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </nav>

        <div className="hidden shrink-0 flex-col gap-2.5 border-t border-slate-800 px-4 py-3 text-xs text-slate-400 md:flex">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate font-medium text-slate-300">{auth.username}</div>
              <div className="text-[10px] text-slate-500">
                {isSuperAdmin
                  ? t('settings.roles.superadmin')
                  : isAdmin
                    ? t('settings.roles.admin')
                    : t('settings.roles.user')}
              </div>
            </div>
            <div className="flex shrink-0 gap-1.5">
              <button
                onClick={() => setPage('settings')}
                title={t('shell.nav.settings')}
                className={`rounded-md p-1.5 transition ${
                  page === 'settings'
                    ? 'bg-sky-500/20 text-sky-300'
                    : 'text-slate-400 hover:bg-slate-800 hover:text-white'
                }`}
              >
                <SettingsIcon className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={handleLogout}
                title={t('shell.auth.logout')}
                className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-rose-400"
              >
                <LogOut className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {isAdmin && currentVersion ? (
              <div className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  title={updatePillTitle}
                  onClick={() => setShowUpdateModal(true)}
                  className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition ${
                    updateInfo?.update_available && !latestIsPrerelease
                      ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40 hover:bg-emerald-500/30'
                      : updatePillIsPrerelease
                        ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40 hover:bg-amber-500/30'
                        : 'bg-slate-800/80 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  }`}
                >
                  {updateInfo?.update_available && <ArrowUpCircle className="h-3 w-3 shrink-0" />}
                  <span className="min-w-0 truncate">
                    {updateInfo?.update_available && updateInfo.latest_version
                      ? t('shell.update.available', { version: `v${updateInfo.latest_version}` })
                      : `v${currentVersion}`}
                  </span>
                  {updatePillIsPrerelease && (
                    <span className="shrink-0 rounded bg-amber-500/25 px-1 py-px text-[9px] font-bold uppercase text-amber-200">
                      {t('shell.update.prereleaseShort')}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  disabled={checkingUpdate}
                  onClick={() => checkUpdate(true)}
                  title={t('shell.update.checkNow')}
                  aria-label={t('shell.update.checkNow')}
                  className="shrink-0 rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-sky-300 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${checkingUpdate ? 'animate-spin' : ''}`} />
                </button>
              </div>
            ) : (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-500">
                {currentVersion ? `v${currentVersion}` : ''}
                {currentIsPrerelease && (
                  <span
                    title={t('shell.update.prereleaseInstalledTooltip', {
                      version: currentVersion ? `v${currentVersion}` : '',
                    })}
                    className="rounded-full bg-amber-500/20 px-1.5 py-px font-sans text-[9px] font-bold uppercase text-amber-300 ring-1 ring-amber-500/40"
                  >
                    {t('shell.update.prereleaseShort')}
                  </span>
                )}
              </span>
            )}
            <div className="flex shrink-0 items-center gap-1.5">
              <ThemeToggle />
              <LangToggle />
              {auth.homepage_url && (
                <a
                  href={auth.homepage_url}
                  title={t('shell.tooltip.openHome', { url: auth.homepage_url })}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-sky-600 px-2 py-1 text-[11px] font-semibold text-white shadow-sm shadow-sky-950/40 transition hover:bg-sky-500"
                >
                  <Home className="h-3 w-3 shrink-0" />
                  <span>{t('shell.openHome')}</span>
                  <ArrowUpRight className="hidden h-3 w-3 shrink-0 opacity-80 lg:inline" />
                </a>
              )}
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <main
        ref={mainRef}
        className="min-w-0 flex-1 overflow-y-auto p-3 pb-24 sm:p-4 md:px-6 md:pt-0 md:pb-6"
      >
        <div className="mx-auto max-w-7xl space-y-4">
          {isAdmin &&
            updateInfo?.update_available &&
            updateInfo.latest_version &&
            !updateDismissed && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-500/40 bg-sky-500/10 px-4 py-2.5 text-sm text-sky-200 md:first:mt-5">
              <div className="flex flex-wrap items-center gap-2">
                <ArrowUpCircle className="h-4 w-4 shrink-0 text-sky-400" />
                <span>
                  {t('shell.update.banner', { version: `v${updateInfo.latest_version}` })}
                </span>
                {latestIsPrerelease && (
                  <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-300 ring-1 ring-amber-500/40">
                    {t('shell.update.prereleaseBannerNotice')}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isUpdating}
                  title={t('shell.update.applyNow')}
                  onClick={() => handleApplyUpdate()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-60"
                >
                  {isUpdating ? (
                    <RefreshCw className="h-3 w-3 animate-spin" />
                  ) : (
                    <ArrowUpCircle className="h-3 w-3" />
                  )}
                  {t('shell.update.applyNow')}
                </button>
                {updateInfo.release_url && (
                  <a
                    href={updateInfo.release_url}
                    target="_blank"
                    rel="noreferrer"
                    title={t('tooltip.openRelease')}
                    className="inline-flex items-center gap-1 rounded-lg border border-sky-400/30 px-2.5 py-1 text-xs font-medium text-sky-200 hover:bg-sky-500/20"
                  >
                    {t('shell.update.viewRelease')}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
                <button
                  type="button"
                  title={t('tooltip.openUpdates')}
                  onClick={() => setShowUpdateModal(true)}
                  className="rounded-lg border border-sky-400/30 bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-100 hover:bg-sky-500/25"
                >
                  {t('shell.update.modalTitle')}
                </button>
                <button
                  type="button"
                  title={t('common.close')}
                  onClick={() => setUpdateDismissed(true)}
                  className="rounded p-1 text-sky-300/70 hover:bg-sky-500/20 hover:text-white"
                  aria-label={t('common.close')}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}
          {auth.must_change_password && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200 md:first:mt-5">
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>{t('shell.auth.defaultPasswordBanner')}</span>
              </div>
              <button
                type="button"
                title={t('tooltip.changePassword')}
                onClick={openPwdModal}
                className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
              >
                {t('shell.auth.changePassword')}
              </button>
            </div>
          )}
          {page === 'dashboard' && (
            <Dashboard
              key={pageRefreshKey}
              onOpenSecurity={isAdmin ? () => setPage('security') : undefined}
            />
          )}
          {page === 'apps' && (
            <Apps
              key={pageRefreshKey}
              canManage={isAdmin}
              initialCategories={auth.app_categories ?? []}
            />
          )}
          {isAdmin && page === 'stacks' && (
            <Stacks key={pageRefreshKey} baseDomain={auth.base_domain ?? undefined} />
          )}
          {isAdmin && page === 'containers' && <Containers key={pageRefreshKey} />}
          {isAdmin && page === 'proxy' && (
            <Proxy
              key={pageRefreshKey}
              baseDomain={auth.base_domain ?? undefined}
              defaultEmail={auth.ssl_email ?? auth.default_username ?? undefined}
            />
          )}
          {isAdmin && page === 'security' && (
            <Security key={pageRefreshKey} onOpenSettings={() => setPage('settings')} />
          )}
          {page === 'settings' && (
            <Settings
              key={pageRefreshKey}
              username={auth.username}
              role={auth.role ?? 'user'}
              updateInfo={isAdmin ? updateInfo : null}
              checkingUpdate={checkingUpdate}
              onCheckUpdate={checkUpdate}
              onOpenUpdateModal={() => setShowUpdateModal(true)}
              onSettingsSaved={checkAuth}
            />
          )}
        </div>
      </main>

      {/* Fixed Bottom Navigation (smartphone) */}
      <nav
        aria-label="Mobile navigation"
        className={`pb-safe fixed inset-x-0 bottom-0 z-30 grid border-t border-slate-800 bg-slate-900/95 backdrop-blur-md md:hidden ${
          isAdmin ? 'grid-cols-6' : 'grid-cols-2'
        }`}
      >
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            title={item.label}
            onClick={() => setPage(item.id)}
            className={`flex min-h-[56px] flex-col items-center justify-center gap-1 px-1 py-2 text-[10px] font-medium transition ${
              page === item.id ? 'text-sky-300' : 'text-slate-400 active:text-slate-200'
            }`}
          >
            <span
              className={`flex items-center justify-center rounded-full px-3 py-0.5 ${
                page === item.id ? 'bg-sky-500/20' : ''
              }`}
            >
              {item.icon}
            </span>
            <span className="max-w-full truncate">{item.label}</span>
          </button>
        ))}
      </nav>

      {/* Change Password Modal */}
      {showPwdModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={handlePasswordChange}
            className="flex max-h-[90dvh] w-full max-w-sm flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                <KeyRound className="h-4 w-4 text-amber-400" />
                {t('shell.auth.changePassword')}
              </h3>
              <button
                type="button"
                disabled={pwdBusy}
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setShowPwdModal(false)}
                className="text-slate-400 hover:text-white disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {pwdMsg && (
              <div
                className={`mb-3 rounded-lg border p-2 text-xs ${
                  pwdMsg.type === 'ok'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
                }`}
              >
                {pwdMsg.text}
              </div>
            )}
            <div className="space-y-3">
              <PasswordInput
                autoComplete="new-password"
                placeholder={t('shell.auth.newPassword')}
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
              />
              <PasswordInput
                autoComplete="new-password"
                placeholder={t('shell.auth.confirmPassword')}
                value={confirmPwd}
                onChange={(e) => setConfirmPwd(e.target.value)}
              />
            </div>
            </div>
            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-5 py-3">
              <button
                type="button"
                disabled={pwdBusy}
                title={t('common.close')}
                onClick={() => setShowPwdModal(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40"
              >
                {t('common.close')}
              </button>
              <button
                type="submit"
                disabled={pwdBusy}
                title={t('shell.auth.changePassword')}
                className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {t('common.update')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Update Info Modal */}
      {isAdmin && showUpdateModal && updateInfo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                <ArrowUpCircle className="h-4 w-4 text-sky-400" />
                {t('shell.update.modalTitle')}
              </h3>
              <button
                type="button"
                disabled={isUpdating}
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setShowUpdateModal(false)}
                className="text-slate-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5 text-xs">
              <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
                <span className="text-slate-400">{t('shell.update.channelLabel')}</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    updateInfo.include_prereleases
                      ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                      : 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {updateInfo.include_prereleases
                    ? t('shell.update.channelPrerelease')
                    : t('shell.update.channelStable')}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                  <div className="text-slate-400">{t('shell.update.currentVersion')}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-sm font-semibold text-white">
                    <span>v{updateInfo.current_version}</span>
                    {currentIsPrerelease && (
                      <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-sans text-[9px] font-bold uppercase text-amber-300 ring-1 ring-amber-500/40">
                        {t('shell.update.prereleaseBadge')}
                      </span>
                    )}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                  <div className="text-slate-400">{t('shell.update.latestVersion')}</div>
                  <div
                    className={`mt-1 flex flex-wrap items-center gap-1.5 font-mono text-sm font-semibold ${
                      updateInfo.update_available ? 'text-emerald-400' : 'text-slate-200'
                    }`}
                  >
                    <span>{updateInfo.latest_version ? `v${updateInfo.latest_version}` : '—'}</span>
                    {updateInfo.latest_version && updateInfo.latest_is_prerelease && (
                      <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-sans text-[9px] font-bold uppercase text-amber-300 ring-1 ring-amber-500/40">
                        {t('shell.update.prereleaseBadge')}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {updateInfo.error && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-rose-300">
                  {updateInfo.error}
                </div>
              )}

              {!updateInfo.error && !updateInfo.latest_version && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 text-slate-400">
                  {t('shell.update.noRelease')}
                </div>
              )}

              {!updateInfo.error && updateInfo.latest_version && !updateInfo.update_available && (
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-emerald-300">
                  {t('shell.update.upToDate')}
                </div>
              )}

              {isUpdating && (
                <div className="flex items-center gap-2.5 rounded-lg bg-emerald-500/15 p-3 text-emerald-200 ring-1 ring-emerald-500/30">
                  <RefreshCw className="h-4 w-4 shrink-0 animate-spin text-emerald-400" />
                  <span>
                    {updatePhase === 'applying'
                      ? activeUpdateTarget
                        ? t('shell.update.applyingVersion', { version: `v${activeUpdateTarget}` })
                        : t('shell.update.applying')
                      : t('shell.update.restarting')}
                  </span>
                </div>
              )}

              {updatePhase === 'error' && updateError && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-rose-300">
                  {updateError}
                </div>
              )}

              {updateInfo.update_available && (
                <div className="space-y-3 rounded-lg border border-sky-500/30 bg-sky-500/10 p-3">
                  {!isUpdating && (
                    <button
                      type="button"
                      title={t('shell.update.applyNow')}
                      onClick={() => handleApplyUpdate()}
                      className="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-500 px-3 py-2 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400"
                    >
                      <ArrowUpCircle className="h-4 w-4" />
                      {t('shell.update.applyNow')}
                      {updateInfo.latest_version ? ` (v${updateInfo.latest_version})` : ''}
                    </button>
                  )}

                  <div className="space-y-1.5 border-t border-sky-500/20 pt-2.5">
                    <div className="font-medium text-sky-200">
                      {t('shell.update.orManual')}
                    </div>
                    <div className="flex items-center gap-2 rounded-md bg-slate-950 px-2.5 py-2">
                      <code className="flex-1 truncate font-mono text-[11px] text-emerald-300">
                        {manualUpdateCmd}
                      </code>
                      <button
                        type="button"
                        title={t('tooltip.copyCmd')}
                        onClick={handleCopyUpdateCmd}
                        className="inline-flex shrink-0 items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                      >
                        {copiedCmd ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" />
                            {t('shell.update.copied')}
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            {t('shell.update.copyCmd')}
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {(loadingRollback ||
                (rollbackData && (rollbackData.versions.length > 0 || rollbackData.error))) && (
                <div className="space-y-2.5 rounded-lg border border-amber-500/25 bg-amber-500/5 p-3">
                  <div className="flex items-center gap-1.5 font-medium text-amber-200">
                    <RotateCcw className="h-3.5 w-3.5 text-amber-400" />
                    <span>
                      {t('shell.update.rollbackTitle', {
                        line: rollbackData?.minor_line ?? '',
                      })}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400">{t('shell.update.rollbackDesc')}</p>
                  {loadingRollback ? (
                    <div className="flex items-center gap-2 text-[11px] text-slate-400">
                      <RefreshCw className="h-3 w-3 animate-spin" />
                      {t('shell.update.rollbackLoading')}
                    </div>
                  ) : rollbackData?.error ? (
                    <div className="text-[11px] text-rose-300">{rollbackData.error}</div>
                  ) : (
                    rollbackData && (
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          value={selectedRollbackVersion}
                          disabled={isUpdating}
                          onChange={(e) => setSelectedRollbackVersion(e.target.value)}
                          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white focus:border-amber-500 focus:outline-none disabled:opacity-50"
                        >
                          {rollbackData.versions.map((v) => (
                            <option key={v.version} value={v.version}>
                              v{v.version} —{' '}
                              {v.is_prerelease
                                ? t('shell.update.prereleaseBadge')
                                : t('shell.update.stableBadge')}
                            </option>
                          ))}
                        </select>
                        {(() => {
                          const match = rollbackData.versions.find(
                            (v) => v.version === selectedRollbackVersion
                          );
                          return match?.release_url ? (
                            <a
                              href={match.release_url}
                              target="_blank"
                              rel="noreferrer"
                              title={t('tooltip.openRelease')}
                              className="inline-flex items-center justify-center rounded-lg border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:bg-slate-700 hover:text-white"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </a>
                          ) : null;
                        })()}
                        <button
                          type="button"
                          disabled={isUpdating || !selectedRollbackVersion}
                          title={t('shell.update.rollbackTooltip', {
                            version: selectedRollbackVersion ? `v${selectedRollbackVersion}` : '',
                          })}
                          onClick={() => handleApplyUpdate(selectedRollbackVersion)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          {t('shell.update.rollbackBtn')}
                        </button>
                      </div>
                    )
                  )}
                </div>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 px-5 py-3">
              <button
                type="button"
                disabled={checkingUpdate || isUpdating}
                title={t('shell.update.checkNow')}
                onClick={() => {
                  checkUpdate(true);
                  loadRollbackVersions(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                {checkingUpdate ? t('shell.update.checking') : t('shell.update.checkNow')}
              </button>
              <div className="flex gap-2">
                {updateInfo.release_url && (
                  <a
                    href={updateInfo.release_url}
                    target="_blank"
                    rel="noreferrer"
                    title={t('tooltip.openRelease')}
                    className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500"
                  >
                    {t('shell.update.viewRelease')}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
                <button
                  type="button"
                  disabled={isUpdating}
                  title={t('common.close')}
                  onClick={() => setShowUpdateModal(false)}
                  className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {t('common.close')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
