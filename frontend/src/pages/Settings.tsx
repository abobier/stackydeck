import React, { useEffect, useState } from 'react';
import {
  AppWindow,
  Archive,
  Check,
  ChevronDown,
  ChevronUp,
  Pencil,
  Save,
  Server,
  Globe,
  Database,
  Shield,
  SlidersHorizontal,
  Lock,
  RefreshCw,
  KeyRound,
  ArrowUpCircle,
  FolderOpen,
  FileKey,
  AlertTriangle,
  ArrowRight,
  ExternalLink,
  Home,
  Loader2,
  Plus,
  Users,
  Trash2,
  Eye,
  EyeOff,
  Monitor,
  Moon,
  Sun,
  UserPlus,
  X,
  Settings as SettingsIcon,
} from 'lucide-react';
import { apiRequest } from '../api';
import BackupsPanel from '../components/BackupsPanel';
import StickyActionFooter from '../components/StickyActionFooter';
import StickyPageHeader from '../components/StickyPageHeader';
import DomainMigrationModal from '../components/DomainMigrationModal';
import ExecutionOutputModal, { type ExecutionOutputState } from '../components/ExecutionOutputModal';
import LoadingSpinner from '../components/LoadingSpinner';
import { DEFAULT_STACK_LOGS_REFRESH_SECS, STACK_LOGS_REFRESH_PRESETS } from '../composeActions';
import { SUPPORTED_LOCALES, useI18n } from '../i18n';
import { useTheme, type ThemeMode } from '../theme';
import type {
  AppSettings,
  AutheliaStatus,
  BaseDomainMigrationInfo,
  Fallback404Mode,
  StorageMode,
  UpdateInfo,
  UserAccount,
} from '../types';

function SecretInput({
  value,
  onChange,
  placeholder,
  required = true,
  autoComplete = 'new-password',
}: {
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  placeholder?: string;
  required?: boolean;
  autoComplete?: string;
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
        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 pr-10 text-sm text-white focus:border-sky-500 focus:outline-none"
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

function isPrereleaseVersion(version?: string | null): boolean {
  if (!version) return false;
  const trimmed = version.trim().replace(/^v/i, '');
  if (trimmed.includes('-')) return true;
  const parts = trimmed.split('.');
  const patch = Number.parseInt(parts[2] ?? '0', 10);
  return Number.isFinite(patch) && patch > 0;
}

export default function Settings({
  username,
  role,
  updateInfo,
  checkingUpdate,
  onCheckUpdate,
  onOpenUpdateModal,
  onSettingsSaved,
}: {
  username: string | null;
  role: string;
  updateInfo: UpdateInfo | null;
  checkingUpdate: boolean;
  onCheckUpdate: (force: boolean) => void;
  onOpenUpdateModal: () => void;
  onSettingsSaved: () => void;
}) {
  const { locale, setLocale, t } = useI18n();
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const isSuperAdmin = role === 'superadmin';
  const isAdmin = role === 'admin' || isSuperAdmin;
  type SettingsTab =
    | 'general'
    | 'customization'
    | 'storage'
    | 'backups'
    | 'security'
    | 'users'
    | 'account';
  const [activeTab, setActiveTab] = useState<SettingsTab>(isAdmin ? 'general' : 'account');

  useEffect(() => {
    if (!isAdmin) {
      setActiveTab('account');
    }
  }, [isAdmin]);

  // Current user password state (available to all roles)
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [pwdBusy, setPwdBusy] = useState(false);
  const [pwdFeedback, setPwdFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Admin settings state
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [serverName, setServerName] = useState('');
  const [loginShowHostname, setLoginShowHostname] = useState(false);
  const [defaultPage, setDefaultPage] = useState<string>('dashboard');
  const [appCategories, setAppCategories] = useState<string[]>([]);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [editingCatIdx, setEditingCatIdx] = useState<number | null>(null);
  const [editingCatValue, setEditingCatValue] = useState('');
  const [pendingCategoryRenames, setPendingCategoryRenames] = useState<
    { from: string; to: string }[]
  >([]);
  const [baseDomain, setBaseDomain] = useState('');
  const [sslEmail, setSslEmail] = useState('');
  const [retentionHours, setRetentionHours] = useState(168);
  const [stackLogsRefreshSecs, setStackLogsRefreshSecs] = useState(
    DEFAULT_STACK_LOGS_REFRESH_SECS
  );
  const [includePrereleases, setIncludePrereleases] = useState(false);
  const [homepageEnabled, setHomepageEnabled] = useState(false);
  const [homepageDomain, setHomepageDomain] = useState('');
  const [homepageRequireAuth, setHomepageRequireAuth] = useState(false);
  const [fallback404Mode, setFallback404Mode] = useState<Fallback404Mode>('444');
  const [fallback404UseSubdomain, setFallback404UseSubdomain] = useState(false);
  const [fallback404Url, setFallback404Url] = useState('');
  const [fallback404Title, setFallback404Title] = useState('');
  const [fallback404Message, setFallback404Message] = useState('');
  const [fallback404Html, setFallback404Html] = useState('');
  const [storageMode, setStorageMode] = useState<StorageMode>('unified');
  const [stacksDir, setStacksDir] = useState('');
  const [configsDir, setConfigsDir] = useState('');
  const [dataDir, setDataDir] = useState('');
  const [globalEnv, setGlobalEnv] = useState('');
  const [securityMgmtEnabled, setSecurityMgmtEnabled] = useState(true);
  const [securityProtectedPorts, setSecurityProtectedPorts] = useState('22, 80, 443');
  const [securityF2bBantime, setSecurityF2bBantime] = useState('1h');
  const [securityF2bFindtime, setSecurityF2bFindtime] = useState('10m');
  const [securityF2bMaxretry, setSecurityF2bMaxretry] = useState(10);
  const [securityF2bIgnoreip, setSecurityF2bIgnoreip] = useState(
    '127.0.0.1/8 ::1 172.16.0.0/12 10.0.0.0/8 192.168.0.0/16'
  );
  const [autheliaEnabled, setAutheliaEnabled] = useState(false);
  const [autheliaDomain, setAutheliaDomain] = useState('');
  const [autheliaDefaultPolicy, setAutheliaDefaultPolicy] = useState<'one_factor' | 'two_factor'>(
    'one_factor'
  );
  const [autheliaStatus, setAutheliaStatus] = useState<AutheliaStatus | null>(null);
  const [autheliaSyncing, setAutheliaSyncing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadingSettings, setLoadingSettings] = useState(isAdmin);
  const [loadingUsers, setLoadingUsers] = useState(isAdmin);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Base domain migration modal state
  const [migrationInfo, setMigrationInfo] = useState<BaseDomainMigrationInfo | null>(null);
  const [newAdminUrl, setNewAdminUrl] = useState<string | null>(null);
  const [showBaseDomainConfirm, setShowBaseDomainConfirm] = useState(false);
  const [redirectingUrl, setRedirectingUrl] = useState<string | null>(null);
  const [execModal, setExecModal] = useState<ExecutionOutputState | null>(null);

  // Admin user management state
  const [users, setUsers] = useState<UserAccount[]>([]);
  const [usersFeedback, setUsersFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null
  );
  const [newUsername, setNewUsername] = useState('');
  const [newUserPwd, setNewUserPwd] = useState('');
  const [newUserRole, setNewUserRole] = useState<'user' | 'admin'>('user');
  const [newUserForceChange, setNewUserForceChange] = useState(false);
  const [userBusy, setUserBusy] = useState(false);
  const [resetPwdUserId, setResetPwdUserId] = useState<number | null>(null);
  const [resetPwdValue, setResetPwdValue] = useState('');

  const loadSettings = async () => {
    setLoadingSettings(true);
    try {
      const data = await apiRequest<AppSettings>('/api/settings');
      setSettings(data);
      setServerName(data.server_name);
      setLoginShowHostname(Boolean(data.login_show_hostname));
      setDefaultPage(data.default_page || 'dashboard');
      setAppCategories(Array.isArray(data.app_categories) ? data.app_categories : []);
      setEditingCatIdx(null);
      setEditingCatValue('');
      setPendingCategoryRenames([]);
      setBaseDomain(data.base_domain);
      setSslEmail(data.ssl_email);
      setRetentionHours(data.metrics_retention_hours);
      setStackLogsRefreshSecs(data.stack_logs_refresh_secs ?? DEFAULT_STACK_LOGS_REFRESH_SECS);
      setIncludePrereleases(Boolean(data.include_prereleases));
      setHomepageEnabled(Boolean(data.homepage_enabled));
      setHomepageDomain(data.homepage_domain ?? '');
      setHomepageRequireAuth(Boolean(data.homepage_require_auth));
      const resolved404Mode: Fallback404Mode =
        data.fallback_404_mode === '404' ||
        data.fallback_404_mode === 'redirect' ||
        data.fallback_404_mode === 'html' ||
        data.fallback_404_mode === '444'
          ? data.fallback_404_mode
          : data.fallback_404_enabled
            ? data.fallback_404_url
              ? 'redirect'
              : '404'
            : '444';
      setFallback404Mode(resolved404Mode);
      setFallback404UseSubdomain(Boolean(data.fallback_404_use_subdomain));
      setFallback404Url(data.fallback_404_url ?? '');
      setFallback404Title(data.fallback_404_title ?? '');
      setFallback404Message(data.fallback_404_message ?? '');
      setFallback404Html(data.fallback_404_html ?? '');
      setStorageMode(data.storage_mode === 'separate' ? 'separate' : 'unified');
      setStacksDir(data.stacks_dir);
      setConfigsDir(data.configs_dir);
      setDataDir(data.data_dir);
      setGlobalEnv(data.global_env);
      setSecurityMgmtEnabled(data.security_management_enabled !== false);
      setSecurityProtectedPorts(data.security_protected_ports ?? '22, 80, 443');
      setSecurityF2bBantime(data.security_f2b_bantime ?? '1h');
      setSecurityF2bFindtime(data.security_f2b_findtime ?? '10m');
      setSecurityF2bMaxretry(data.security_f2b_maxretry ?? 10);
      setSecurityF2bIgnoreip(
        data.security_f2b_ignoreip ?? '127.0.0.1/8 ::1 172.16.0.0/12 10.0.0.0/8 192.168.0.0/16'
      );
      setAutheliaEnabled(Boolean(data.authelia_enabled));
      setAutheliaDomain(data.authelia_domain ?? '');
      setAutheliaDefaultPolicy(
        data.authelia_default_policy === 'two_factor' ? 'two_factor' : 'one_factor'
      );
      apiRequest<AutheliaStatus>('/api/authelia/status')
        .then((st) => setAutheliaStatus(st))
        .catch(() => setAutheliaStatus(null));
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setLoadingSettings(false);
    }
  };

  const loadUsers = async () => {
    setLoadingUsers(true);
    try {
      const list = await apiRequest<UserAccount[]>('/api/users');
      setUsers(list);
    } catch (e: any) {
      setUsersFeedback({ type: 'err', text: e.message });
    } finally {
      setLoadingUsers(false);
    }
  };

  useEffect(() => {
    if (isAdmin) {
      loadSettings();
      loadUsers();
    }
  }, [isAdmin]);

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdFeedback(null);
    if (newPwd.length < 8) {
      setPwdFeedback({ type: 'err', text: t('shell.auth.passwordTooShort') });
      return;
    }
    if (newPwd !== confirmPwd) {
      setPwdFeedback({ type: 'err', text: t('shell.auth.passwordMismatch') });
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
      setPwdFeedback({ type: 'ok', text: t('settings.password.saved') });
      onSettingsSaved();
    } catch (err: any) {
      setPwdFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setPwdBusy(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setUsersFeedback(null);
    if (newUserPwd.length < 8) {
      setUsersFeedback({ type: 'err', text: t('shell.auth.passwordTooShort') });
      return;
    }
    setUserBusy(true);
    try {
      const created = await apiRequest<UserAccount>('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: newUsername.trim(),
          password: newUserPwd,
          role: newUserRole,
          must_change_password: newUserForceChange,
        }),
      });
      setNewUsername('');
      setNewUserPwd('');
      setNewUserRole('user');
      setNewUserForceChange(false);
      setUsersFeedback({
        type: 'ok',
        text: t('settings.users.created', { username: created.username }),
      });
      await loadUsers();
    } catch (err: any) {
      setUsersFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setUserBusy(false);
    }
  };

  const handleUpdateUserRole = async (u: UserAccount, targetRole: string) => {
    setUsersFeedback(null);
    setUserBusy(true);
    try {
      const updated = await apiRequest<UserAccount>(`/api/users/${u.id}`, {
        method: 'PUT',
        body: JSON.stringify({ role: targetRole }),
      });
      setUsersFeedback({
        type: 'ok',
        text: t('settings.users.updated', { username: updated.username }),
      });
      await loadUsers();
      if (username && u.username.toLowerCase() === username.toLowerCase()) {
        onSettingsSaved();
      }
    } catch (err: any) {
      setUsersFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setUserBusy(false);
    }
  };

  const handleResetUserPassword = async (u: UserAccount) => {
    setUsersFeedback(null);
    if (resetPwdValue.length < 8) {
      setUsersFeedback({ type: 'err', text: t('shell.auth.passwordTooShort') });
      return;
    }
    setUserBusy(true);
    try {
      await apiRequest<UserAccount>(`/api/users/${u.id}`, {
        method: 'PUT',
        body: JSON.stringify({ password: resetPwdValue, must_change_password: true }),
      });
      setResetPwdUserId(null);
      setResetPwdValue('');
      setUsersFeedback({
        type: 'ok',
        text: t('settings.users.pwdResetDone', { username: u.username }),
      });
      await loadUsers();
    } catch (err: any) {
      setUsersFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setUserBusy(false);
    }
  };

  const handleDeleteUser = async (u: UserAccount) => {
    if (!window.confirm(t('settings.users.confirmDelete', { username: u.username }))) return;
    setUsersFeedback(null);
    setUserBusy(true);
    try {
      await apiRequest(`/api/users/${u.id}`, { method: 'DELETE' });
      setUsersFeedback({
        type: 'ok',
        text: t('settings.users.deleted', { username: u.username }),
      });
      await loadUsers();
    } catch (err: any) {
      setUsersFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setUserBusy(false);
    }
  };

  const isDifferentOriginHost = (urlStr?: string | null): boolean => {
    if (!urlStr) return false;
    try {
      return new URL(urlStr).host.toLowerCase() !== window.location.host.toLowerCase();
    } catch {
      return false;
    }
  };

  const currentEffectiveBase = (settings?.effective_base_domain || '').trim().toLowerCase();
  const nextEnteredBase = baseDomain.trim().toLowerCase();
  const willChangeBaseDomain = Boolean(
    currentEffectiveBase && nextEnteredBase && currentEffectiveBase !== nextEnteredBase
  );

  const performSave = async () => {
    setShowBaseDomainConfirm(false);
    setBusy(true);
    setFeedback(null);
    const prevIncludePrereleases = Boolean(settings?.include_prereleases);
    try {
      const payload: Record<string, unknown> = {
        server_name: serverName,
        login_show_hostname: loginShowHostname,
        default_page: defaultPage,
        app_categories: appCategories,
        ...(pendingCategoryRenames.length > 0
          ? { app_category_renames: pendingCategoryRenames }
          : {}),
        base_domain: baseDomain,
        ssl_email: sslEmail,
        metrics_retention_hours: Number(retentionHours),
        stack_logs_refresh_secs: Number(stackLogsRefreshSecs),
        include_prereleases: includePrereleases,
        homepage_enabled: homepageEnabled,
        homepage_domain: homepageDomain.trim(),
        homepage_require_auth: homepageRequireAuth,
        fallback_404_mode: fallback404Mode,
        fallback_404_use_subdomain: fallback404UseSubdomain,
        fallback_404_enabled: fallback404Mode !== '444',
        fallback_404_url: fallback404Url.trim(),
        fallback_404_title: fallback404Title.trim(),
        fallback_404_message: fallback404Message.trim(),
        fallback_404_html: fallback404Html,
        storage_mode: storageMode,
        stacks_dir: stacksDir,
        global_env: globalEnv,
        security_management_enabled: securityMgmtEnabled,
        security_protected_ports: securityProtectedPorts.trim(),
        security_f2b_bantime: securityF2bBantime.trim(),
        security_f2b_findtime: securityF2bFindtime.trim(),
        security_f2b_maxretry: Number(securityF2bMaxretry),
        security_f2b_ignoreip: securityF2bIgnoreip.trim(),
        authelia_enabled: autheliaEnabled,
        authelia_domain: autheliaDomain.trim().toLowerCase(),
        authelia_default_policy: autheliaDefaultPolicy,
      };
      if (storageMode === 'separate') {
        payload.configs_dir = configsDir;
        payload.data_dir = dataDir;
      }
      const updated = await apiRequest<AppSettings>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setSettings(updated);
      setServerName(updated.server_name);
      setLoginShowHostname(Boolean(updated.login_show_hostname));
      setDefaultPage(updated.default_page || 'dashboard');
      setAppCategories(Array.isArray(updated.app_categories) ? updated.app_categories : []);
      setEditingCatIdx(null);
      setEditingCatValue('');
      setPendingCategoryRenames([]);
      setBaseDomain(updated.base_domain);
      setSslEmail(updated.ssl_email);
      setRetentionHours(updated.metrics_retention_hours);
      setStackLogsRefreshSecs(updated.stack_logs_refresh_secs ?? DEFAULT_STACK_LOGS_REFRESH_SECS);
      setIncludePrereleases(Boolean(updated.include_prereleases));
      setHomepageEnabled(Boolean(updated.homepage_enabled));
      setHomepageDomain(updated.homepage_domain ?? '');
      setHomepageRequireAuth(Boolean(updated.homepage_require_auth));
      const saved404Mode: Fallback404Mode =
        updated.fallback_404_mode === '404' ||
        updated.fallback_404_mode === 'redirect' ||
        updated.fallback_404_mode === 'html' ||
        updated.fallback_404_mode === '444'
          ? updated.fallback_404_mode
          : updated.fallback_404_enabled
            ? updated.fallback_404_url
              ? 'redirect'
              : '404'
            : '444';
      setFallback404Mode(saved404Mode);
      setFallback404UseSubdomain(Boolean(updated.fallback_404_use_subdomain));
      setFallback404Url(updated.fallback_404_url ?? '');
      setFallback404Title(updated.fallback_404_title ?? '');
      setFallback404Message(updated.fallback_404_message ?? '');
      setFallback404Html(updated.fallback_404_html ?? '');
      setStorageMode(updated.storage_mode === 'separate' ? 'separate' : 'unified');
      setStacksDir(updated.stacks_dir);
      setConfigsDir(updated.configs_dir);
      setDataDir(updated.data_dir);
      setGlobalEnv(updated.global_env);
      setAutheliaEnabled(Boolean(updated.authelia_enabled));
      setAutheliaDomain(updated.authelia_domain ?? '');
      setAutheliaDefaultPolicy(
        updated.authelia_default_policy === 'two_factor' ? 'two_factor' : 'one_factor'
      );
      apiRequest<AutheliaStatus>('/api/authelia/status')
        .then((st) => setAutheliaStatus(st))
        .catch(() => {});
      if (updated.authelia_warning) {
        setFeedback({
          type: 'err',
          text: `${t('settings.saved')}\n${updated.authelia_warning}`,
        });
      } else {
        setFeedback({ type: 'ok', text: t('settings.saved') });
      }

      const switchedHost = isDifferentOriginHost(updated.new_admin_url);
      if (switchedHost && updated.new_admin_url) {
        // Avoid calling onSettingsSaved() on the old domain (would bounce to login).
        const target = updated.new_admin_url;
        setNewAdminUrl(target);
        setRedirectingUrl(target);
        window.setTimeout(() => {
          window.location.assign(target);
        }, 2000);
        return;
      }

      if (
        updated.base_domain_migration &&
        (updated.base_domain_migration.protected_updated.length > 0 ||
          (updated.base_domain_migration.protected_pending?.length ?? 0) > 0 ||
          updated.base_domain_migration.app_candidates.length > 0)
      ) {
        setMigrationInfo(updated.base_domain_migration);
      }
      if (prevIncludePrereleases !== Boolean(updated.include_prereleases)) {
        onCheckUpdate(true);
      }
      onSettingsSaved();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (willChangeBaseDomain) {
      setShowBaseDomainConfirm(true);
      return;
    }
    await performSave();
  };

  const insertDetectedDefaults = () => {
    if (!settings?.detected_env) return;
    const d = settings.detected_env;
    const existingKeys = new Set(
      globalEnv
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#') && line.includes('='))
        .map((line) => line.split('=')[0].trim())
    );
    const candidates: [string, string][] = [
      ['TZ', d.tz],
      ['PUID', String(d.puid)],
      ['PGID', String(d.pgid)],
      ['UID', String(d.uid)],
      ['GID', String(d.gid)],
    ];
    const missing = candidates
      .filter(([k]) => !existingKeys.has(k))
      .map(([k, v]) => `${k}=${v}`);
    if (missing.length === 0) return;
    const sep = globalEnv.trim().length > 0 && !globalEnv.endsWith('\n') ? '\n' : '';
    setGlobalEnv(`${globalEnv}${sep}${missing.join('\n')}\n`);
  };

  const normalizedStacksInput = stacksDir.trim().replace(/\/+$/, '');
  const mountedRoot = (settings?.mounted_stacks_root || '').replace(/\/+$/, '');
  const isStacksPathOutsideMount =
    Boolean(settings) &&
    Boolean(normalizedStacksInput) &&
    Boolean(mountedRoot) &&
    normalizedStacksInput !== mountedRoot &&
    !normalizedStacksInput.startsWith(`${mountedRoot}/`);

  const retentionOptions = [
    { hours: 24, label: t('settings.retention.24h') },
    { hours: 72, label: t('settings.retention.72h') },
    { hours: 168, label: t('settings.retention.168h') },
    { hours: 336, label: t('settings.retention.336h') },
    { hours: 720, label: t('settings.retention.720h') },
  ];

  const handleAddCategory = () => {
    const trimmed = newCategoryName.trim();
    if (!trimmed || appCategories.length >= 50) return;
    if (appCategories.some((c) => c.toLowerCase() === trimmed.toLowerCase())) {
      setNewCategoryName('');
      return;
    }
    setAppCategories((prev) => [...prev, trimmed]);
    setNewCategoryName('');
  };

  const cancelEditCategory = () => {
    setEditingCatIdx(null);
    setEditingCatValue('');
  };

  const startEditCategory = (idx: number) => {
    setEditingCatIdx(idx);
    setEditingCatValue(appCategories[idx] ?? '');
  };

  const commitEditCategory = () => {
    if (editingCatIdx === null) return;
    const oldName = appCategories[editingCatIdx];
    const nextName = editingCatValue.trim();
    if (!oldName || !nextName) {
      cancelEditCategory();
      return;
    }
    const isDuplicate = appCategories.some(
      (c, i) => i !== editingCatIdx && c.toLowerCase() === nextName.toLowerCase()
    );
    if (isDuplicate) {
      return;
    }
    if (oldName !== nextName) {
      setAppCategories((prev) =>
        prev.map((c, i) => (i === editingCatIdx ? nextName : c))
      );
      setPendingCategoryRenames((prev) => {
        const oldLower = oldName.toLowerCase();
        const existingIdx = prev.findIndex((r) => r.to.toLowerCase() === oldLower);
        if (existingIdx >= 0) {
          const next = prev.map((r, i) =>
            i === existingIdx ? { ...r, to: nextName } : r
          );
          return next.filter((r) => r.from !== r.to);
        }
        return [...prev, { from: oldName, to: nextName }];
      });
    }
    cancelEditCategory();
  };

  const handleRemoveCategory = (idx: number) => {
    cancelEditCategory();
    setAppCategories((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleMoveCategory = (idx: number, dir: -1 | 1) => {
    cancelEditCategory();
    setAppCategories((prev) => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  return (
    <div className="space-y-5">
      <StickyPageHeader className="space-y-4" withDivider={!isAdmin}>
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
          <SettingsIcon className="h-5 w-5 text-sky-400" />
          {t('settings.title')}
        </h2>
        <p className="text-xs text-slate-400">
          {isAdmin ? t('settings.subtitle') : t('settings.subtitleUser')}
        </p>
      </div>

      {isAdmin && (
        <div
          role="tablist"
          className="flex gap-1 overflow-x-auto border-b border-slate-800 no-scrollbar"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'general'}
            title={t('settings.tabs.tooltip.general')}
            onClick={() => setActiveTab('general')}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
              activeTab === 'general'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Server className="h-3.5 w-3.5" />
            {t('settings.tabs.general')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'customization'}
            title={t('settings.tabs.tooltip.customization')}
            onClick={() => setActiveTab('customization')}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
              activeTab === 'customization'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            {t('settings.tabs.customization')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'storage'}
            title={t('settings.tabs.tooltip.storage')}
            onClick={() => setActiveTab('storage')}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
              activeTab === 'storage'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            {t('settings.tabs.storage')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'backups'}
            title={t('settings.tabs.tooltip.backups')}
            onClick={() => setActiveTab('backups')}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
              activeTab === 'backups'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Archive className="h-3.5 w-3.5" />
            {t('settings.tabs.backups')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'security'}
            title={t('settings.tabs.tooltip.security')}
            onClick={() => setActiveTab('security')}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
              activeTab === 'security'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Shield className="h-3.5 w-3.5" />
            {t('settings.tabs.security')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'users'}
            title={t('settings.tabs.tooltip.users')}
            onClick={() => setActiveTab('users')}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
              activeTab === 'users'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Users className="h-3.5 w-3.5" />
            {t('settings.tabs.users')}
            <span className="rounded-full bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
              {users.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'account'}
            title={t('settings.tabs.tooltip.account')}
            onClick={() => setActiveTab('account')}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
              activeTab === 'account'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" />
            {t('settings.tabs.account')}
          </button>
        </div>
      )}
      </StickyPageHeader>

      {/* My Account & Password (available to all users) */}
      {(!isAdmin || activeTab === 'account') && (
      <div className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <KeyRound className="h-4 w-4 text-amber-400" />
              {t('settings.password.title')}
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-400">
              {t('settings.password.subtitle')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="truncate font-medium text-slate-200">{username || '—'}</span>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                isSuperAdmin
                  ? 'bg-violet-500/15 text-violet-300 ring-1 ring-violet-500/30'
                  : isAdmin
                    ? 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30'
                    : 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30'
              }`}
            >
              {isSuperAdmin && <Lock className="h-2.5 w-2.5" />}
              {isSuperAdmin
                ? t('settings.roles.superadmin')
                : isAdmin
                  ? t('settings.roles.admin')
                  : t('settings.roles.user')}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs">
          <span className="text-slate-300">{t('settings.account.language')}</span>
          <div className="inline-flex flex-wrap gap-0.5 rounded-md border border-slate-700 bg-slate-950 p-0.5 font-semibold">
            {SUPPORTED_LOCALES.map((lang) => (
              <button
                key={lang.code}
                type="button"
                title={t(lang.tooltipKey)}
                onClick={() => setLocale(lang.code)}
                className={`rounded px-2.5 py-1 transition ${
                  locale === lang.code
                    ? 'bg-sky-500/25 text-sky-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {lang.nativeName}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs">
          <span className="text-slate-300">{t('theme.label')}</span>
          <div
            className="inline-flex rounded-md border border-slate-700 bg-slate-950 p-0.5 font-semibold"
            role="group"
            aria-label={t('theme.label')}
          >
            {(
              [
                {
                  id: 'light' as ThemeMode,
                  label: t('theme.light'),
                  tooltip: t('theme.tooltip.light'),
                  icon: <Sun className="h-3.5 w-3.5" />,
                },
                {
                  id: 'dark' as ThemeMode,
                  label: t('theme.dark'),
                  tooltip: t('theme.tooltip.dark'),
                  icon: <Moon className="h-3.5 w-3.5" />,
                },
                {
                  id: 'auto' as ThemeMode,
                  label: t('theme.auto'),
                  tooltip: t('theme.tooltip.auto'),
                  icon: <Monitor className="h-3.5 w-3.5" />,
                },
              ]
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                title={opt.tooltip}
                aria-pressed={themeMode === opt.id}
                onClick={() => setThemeMode(opt.id)}
                className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 transition ${
                  themeMode === opt.id
                    ? 'bg-sky-500/25 text-sky-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.icon}
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {pwdFeedback && (
          <div
            className={`rounded-lg border p-2.5 text-xs ${
              pwdFeedback.type === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
            }`}
          >
            {pwdFeedback.text}
          </div>
        )}

        <form onSubmit={handlePasswordSubmit} className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:items-end">
          <div>
            <label className="mb-1 block text-xs text-slate-300">
              {t('shell.auth.newPassword')}
            </label>
            <SecretInput
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              placeholder={t('shell.auth.newPassword')}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-300">
              {t('shell.auth.confirmPassword')}
            </label>
            <SecretInput
              value={confirmPwd}
              onChange={(e) => setConfirmPwd(e.target.value)}
              placeholder={t('shell.auth.confirmPassword')}
            />
          </div>
          <div>
            <button
              type="submit"
              disabled={pwdBusy}
              title={t('settings.password.submit')}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
            >
              <KeyRound className="h-4 w-4" />
              {t('settings.password.submit')}
            </button>
          </div>
        </form>
      </div>
      )}

      {/* Admin-only: Full Stack Backups & Schedule */}
      {isAdmin && activeTab === 'backups' && <BackupsPanel />}

      {/* Admin-only: Users & Roles Management */}
      {isAdmin && activeTab === 'users' && (
        <div className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Users className="h-4 w-4 text-sky-400" />
              {t('settings.users.title')}
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-400">{t('settings.users.subtitle')}</p>
          </div>

          {usersFeedback && (
            <div
              className={`rounded-lg border p-2.5 text-xs ${
                usersFeedback.type === 'ok'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
              }`}
            >
              {usersFeedback.text}
            </div>
          )}

          {/* Existing users list */}
          <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-slate-950/50">
            {loadingUsers && users.length === 0 && <LoadingSpinner compact />}
            {users.map((u) => {
              const isSelf =
                Boolean(username) && u.username.toLowerCase() === username!.toLowerCase();
              const targetIsSuperAdmin = u.role === 'superadmin';
              const isResetOpen = resetPwdUserId === u.id;
              return (
                <div key={u.id} className="space-y-2 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="truncate font-medium text-white">{u.username}</span>
                      {isSelf && (
                        <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                          {t('settings.users.youBadge')}
                        </span>
                      )}
                      {u.must_change_password && (
                        <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                          {t('settings.users.mustChangeBadge')}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {targetIsSuperAdmin ? (
                        <span
                          title={t('settings.users.superadminProtected')}
                          className="inline-flex items-center gap-1 rounded-md border border-violet-500/30 bg-violet-500/15 px-2.5 py-1 text-xs font-medium text-violet-200"
                        >
                          <Lock className="h-3 w-3" />
                          {t('settings.roles.superadmin')}
                        </span>
                      ) : (
                        <select
                          disabled={userBusy}
                          value={u.role}
                          onChange={(e) => handleUpdateUserRole(u, e.target.value)}
                          className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-white focus:border-sky-500 focus:outline-none disabled:opacity-50"
                        >
                          <option value="admin">{t('settings.roles.admin')}</option>
                          <option value="user">{t('settings.roles.user')}</option>
                        </select>
                      )}
                      {(!targetIsSuperAdmin || isSuperAdmin) && !isSelf && (
                        <button
                          type="button"
                          disabled={userBusy}
                          onClick={() => {
                            setResetPwdUserId(isResetOpen ? null : u.id);
                            setResetPwdValue('');
                          }}
                          title={t('settings.users.resetPwd')}
                          className="rounded-md border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:bg-slate-700 hover:text-white disabled:opacity-50"
                        >
                          <KeyRound className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={userBusy || isSelf || targetIsSuperAdmin}
                        onClick={() => handleDeleteUser(u)}
                        title={
                          targetIsSuperAdmin
                            ? t('settings.users.superadminProtected')
                            : t('common.delete')
                        }
                        className="rounded-md bg-rose-600/15 p-1.5 text-rose-300 hover:bg-rose-600/25 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  {isResetOpen && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <div className="min-w-[200px] flex-1">
                        <SecretInput
                          value={resetPwdValue}
                          onChange={(e) => setResetPwdValue(e.target.value)}
                          placeholder={t('settings.users.resetPwdPrompt')}
                        />
                      </div>
                      <button
                        type="button"
                        disabled={userBusy}
                        title={t('common.save')}
                        onClick={() => handleResetUserPassword(u)}
                        className="rounded-lg bg-amber-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                      >
                        {t('common.save')}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Add new user form */}
          <form
            onSubmit={handleCreateUser}
            className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/60 p-3"
          >
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
              <UserPlus className="h-3.5 w-3.5 text-emerald-400" />
              {t('settings.users.addUser')}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {t('settings.users.usernameLabel')}
                </label>
                <input
                  required
                  type="text"
                  minLength={3}
                  maxLength={128}
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  placeholder={t('settings.users.usernamePlaceholder')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-400">
                  {t('settings.users.usernameHint')}
                </p>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {t('settings.users.passwordLabel')}
                </label>
                <SecretInput
                  value={newUserPwd}
                  onChange={(e) => setNewUserPwd(e.target.value)}
                  placeholder={t('settings.users.passwordLabel')}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {t('settings.users.roleLabel')}
                </label>
                <select
                  value={newUserRole}
                  onChange={(e) => setNewUserRole(e.target.value as 'user' | 'admin')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                >
                  <option value="user">{t('settings.roles.user')}</option>
                  <option value="admin">{t('settings.roles.admin')}</option>
                </select>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
              <div className="space-y-1">
                <label className="flex items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={newUserForceChange}
                    onChange={(e) => setNewUserForceChange(e.target.checked)}
                    className="rounded border-slate-600 bg-slate-950"
                  />
                  {t('settings.users.forceChange')}
                </label>
                <p>
                  {newUserRole === 'admin'
                    ? t('settings.users.roleAdminHint')
                    : t('settings.users.roleUserHint')}
                </p>
              </div>
              <button
                type="submit"
                disabled={userBusy}
                title={t('settings.users.addUser')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('settings.users.addUser')}
              </button>
            </div>
          </form>
        </div>
      )}

      {isAdmin &&
        (activeTab === 'general' ||
          activeTab === 'customization' ||
          activeTab === 'storage' ||
          activeTab === 'security') &&
        feedback && (
        <div
          className={`rounded-xl border p-3 text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {isAdmin &&
        (activeTab === 'general' ||
          activeTab === 'customization' ||
          activeTab === 'storage' ||
          activeTab === 'security') && (
      loadingSettings && !settings ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70">
          <LoadingSpinner />
        </div>
      ) : (
      <form onSubmit={handleSave} className="space-y-4">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {/* Server & Identity */}
          {activeTab === 'general' && (
          <>
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Server className="h-4 w-4 text-emerald-400" />
              {t('settings.server.title')}
            </h3>
            <div>
              <label className="mb-1 block text-xs text-slate-300">
                {t('settings.server.nameLabel')}
              </label>
              <input
                value={serverName}
                onChange={(e) => setServerName(e.target.value)}
                placeholder={settings?.detected_hostname || 'vps'}
                maxLength={64}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-400">{t('settings.server.nameHelp')}</p>
            </div>
            {settings && (
              <div className="flex flex-wrap gap-2 pt-1 text-[11px]">
                <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                  {t('settings.server.detectedHost')}:{' '}
                  <strong className="font-mono text-white">{settings.detected_hostname}</strong>
                </span>
                <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                  OS: <strong className="text-white">{settings.detected_os}</strong>
                </span>
                <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 font-mono text-slate-400">
                  {settings.stacks_dir}
                </span>
              </div>
            )}
          </div>

          {/* Proxy & SSL Defaults */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Globe className="h-4 w-4 text-sky-400" />
              {t('settings.proxy.title')}
            </h3>
            <div>
              <label className="mb-1 block text-xs text-slate-300">
                {t('settings.proxy.baseDomainLabel')}
              </label>
              <input
                value={baseDomain}
                onChange={(e) => setBaseDomain(e.target.value)}
                placeholder={settings?.effective_base_domain || 'example.com'}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-400">
                {t('settings.proxy.baseDomainHelp')}
              </p>
              {willChangeBaseDomain && (
                <div className="mt-2 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span>
                    {t('settings.baseDomainChange.inlineWarning', {
                      old: currentEffectiveBase,
                      new: nextEnteredBase,
                    })}
                  </span>
                </div>
              )}
              {settings?.pending_domain_migrations &&
                settings.pending_domain_migrations.length > 0 && (
                  <div className="mt-2 space-y-1.5">
                    {settings.pending_domain_migrations.map((mig) => {
                      const count =
                        (mig.protected_pending?.length ?? 0) + mig.app_candidates.length;
                      return (
                        <div
                          key={`${mig.old_base_domain}->${mig.new_base_domain}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-amber-300">
                              {t('settings.domainMigration.pendingBannerTitle', {
                                count,
                                old: mig.old_base_domain,
                              })}
                            </div>
                          </div>
                          <button
                            type="button"
                            title={t('settings.domainMigration.tooltip.openPending', {
                              old: mig.old_base_domain,
                              new: mig.new_base_domain,
                            })}
                            onClick={() => setMigrationInfo(mig)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-amber-400"
                          >
                            <RefreshCw className="h-3 w-3" />
                            {t('settings.domainMigration.pendingBannerAction', {
                              new: mig.new_base_domain,
                            })}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">
                {t('settings.proxy.sslEmailLabel')}
              </label>
              <input
                type="email"
                value={sslEmail}
                onChange={(e) => setSslEmail(e.target.value)}
                placeholder={settings?.effective_ssl_email || 'you@example.com'}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-400">{t('settings.proxy.sslEmailHelp')}</p>
            </div>
          </div>

          {/* Metrics & Storage */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Database className="h-4 w-4 text-violet-400" />
              {t('settings.metrics.title')}
            </h3>
            <div>
              <label className="mb-1 block text-xs text-slate-300">
                {t('settings.metrics.retentionLabel')}
              </label>
              <select
                value={retentionHours}
                onChange={(e) => setRetentionHours(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
              >
                {retentionOptions.map((opt) => (
                  <option key={opt.hours} value={opt.hours}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-slate-400">
                {t('settings.metrics.retentionHelp')}
              </p>
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-300">
                {t('settings.metrics.logsRefreshLabel')}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={300}
                  step={1}
                  value={stackLogsRefreshSecs}
                  onChange={(e) => setStackLogsRefreshSecs(Number(e.target.value))}
                  className="w-24 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
                />
                <div className="flex flex-wrap gap-1">
                  {STACK_LOGS_REFRESH_PRESETS.map((preset) => {
                    const label =
                      preset === 0 ? t('settings.metrics.logsRefreshManual') : `${preset}s`;
                    const active = Number(stackLogsRefreshSecs) === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        title={t('settings.metrics.logsRefreshPresetTooltip', { value: label })}
                        onClick={() => setStackLogsRefreshSecs(preset)}
                        className={`rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                          active
                            ? 'border-sky-500/50 bg-sky-500/20 text-sky-300'
                            : 'border-slate-700 bg-slate-800/80 text-slate-300 hover:bg-slate-800'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">
                {t('settings.metrics.logsRefreshHelp')}
              </p>
            </div>
          </div>

          {/* Updates */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Shield className="h-4 w-4 text-amber-400" />
              {t('settings.account.updates')}
            </h3>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-slate-200">
                  v{updateInfo?.current_version ?? settings?.app_version ?? '—'}
                </span>
                {(updateInfo?.current_is_prerelease ??
                  isPrereleaseVersion(updateInfo?.current_version ?? settings?.app_version)) && (
                  <span
                    title={t('shell.update.prereleaseInstalledTooltip', {
                      version: `v${updateInfo?.current_version ?? settings?.app_version ?? ''}`,
                    })}
                    className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-300 ring-1 ring-amber-500/40"
                  >
                    {t('shell.update.prereleaseBadge')}
                  </span>
                )}
                {updateInfo?.update_available && updateInfo.latest_version && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                    → v{updateInfo.latest_version}
                    {updateInfo.latest_is_prerelease && (
                      <span className="rounded bg-amber-500/25 px-1 py-px text-[9px] font-semibold uppercase text-amber-200">
                        {t('shell.update.prereleaseShort')}
                      </span>
                    )}
                  </span>
                )}
              </div>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  disabled={checkingUpdate}
                  title={t('shell.update.checkNow')}
                  onClick={() => onCheckUpdate(true)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${checkingUpdate ? 'animate-spin' : ''}`} />
                  {t('shell.update.checkNow')}
                </button>
                <button
                  type="button"
                  title={t('tooltip.openUpdates')}
                  onClick={onOpenUpdateModal}
                  className="inline-flex items-center gap-1 rounded-md bg-sky-600 px-2.5 py-1 font-medium text-white hover:bg-sky-500"
                >
                  <ArrowUpCircle className="h-3 w-3" />
                  {t('settings.account.updates')}
                </button>
              </div>
            </div>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs hover:border-slate-700">
              <input
                type="checkbox"
                checked={includePrereleases}
                onChange={(e) => setIncludePrereleases(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
              />
              <div>
                <div className="font-medium text-slate-200">
                  {t('settings.updates.includePrereleasesLabel')}
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {t('settings.updates.includePrereleasesHelp')}
                </p>
              </div>
            </label>
          </div>
          </>
          )}

          {activeTab === 'customization' && (
          <>
          {/* Interface & Sign-in */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-2">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                <SlidersHorizontal className="h-4 w-4 text-sky-400" />
                {t('settings.customization.interfaceTitle')}
              </h3>
              <p className="mt-0.5 text-[11px] text-slate-400">
                {t('settings.customization.interfaceSubtitle')}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:items-start">
              <div>
                <label
                  htmlFor="settings-default-page"
                  className="mb-1 block text-xs text-slate-300"
                >
                  {t('settings.server.defaultPageLabel')}
                </label>
                <select
                  id="settings-default-page"
                  value={defaultPage}
                  onChange={(e) => setDefaultPage(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                >
                  <option value="dashboard">{t('shell.nav.dashboard')}</option>
                  <option value="apps">{t('shell.nav.apps')}</option>
                  <option value="containers">{t('shell.nav.containers')}</option>
                  <option value="stacks">{t('shell.nav.stacks')}</option>
                  <option value="proxy">{t('shell.nav.proxy')}</option>
                  <option value="security">{t('shell.nav.security')}</option>
                  <option value="settings">{t('shell.nav.settings')}</option>
                </select>
                <p className="mt-1 text-[11px] text-slate-400">
                  {t('settings.server.defaultPageHelp')}
                </p>
              </div>
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs hover:border-slate-700 md:mt-5">
                <input
                  type="checkbox"
                  checked={loginShowHostname}
                  onChange={(e) => setLoginShowHostname(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-sky-500 focus:ring-sky-500"
                />
                <div>
                  <div className="font-medium text-slate-200">
                    {t('settings.server.loginShowHostnameLabel')}
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-400">
                    {t('settings.server.loginShowHostnameHelp')}
                  </p>
                </div>
              </label>
            </div>
          </div>

          {/* Application Categories */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-2">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                <AppWindow className="h-4 w-4 text-sky-400" />
                {t('settings.appCategories.title')}
              </h3>
              <p className="mt-0.5 text-[11px] text-slate-400">
                {t('settings.appCategories.subtitle')}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                value={newCategoryName}
                onChange={(e) => setNewCategoryName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddCategory();
                  }
                }}
                maxLength={32}
                placeholder={t('settings.appCategories.placeholder')}
                className="min-w-[200px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none sm:max-w-sm"
              />
              <button
                type="button"
                disabled={!newCategoryName.trim() || appCategories.length >= 50}
                title={t('settings.appCategories.tooltip.add')}
                onClick={handleAddCategory}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('settings.appCategories.addBtn')}
              </button>
            </div>
            {appCategories.length === 0 ? (
              <p className="rounded-lg border border-dashed border-slate-800 bg-slate-950/40 px-3 py-2.5 text-xs text-slate-400">
                {t('settings.appCategories.empty')}
              </p>
            ) : (
              <ul className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-slate-950/50">
                {appCategories.map((cat, idx) => {
                  const isEditing = editingCatIdx === idx;
                  return (
                    <li
                      key={`${cat}-${idx}`}
                      className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-slate-800 font-mono text-[10px] text-slate-400">
                          {idx + 1}
                        </span>
                        {isEditing ? (
                          <input
                            autoFocus
                            maxLength={32}
                            value={editingCatValue}
                            onChange={(e) => setEditingCatValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                commitEditCategory();
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelEditCategory();
                              }
                            }}
                            className="min-w-0 flex-1 rounded-md border border-sky-500 bg-slate-950 px-2.5 py-1 text-sm text-white focus:border-sky-400 focus:outline-none sm:max-w-xs"
                          />
                        ) : (
                          <span className="truncate font-medium text-slate-200">{cat}</span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {isEditing ? (
                          <>
                            <button
                              type="button"
                              disabled={!editingCatValue.trim()}
                              title={t('settings.appCategories.tooltip.saveEdit')}
                              aria-label={t('settings.appCategories.tooltip.saveEdit')}
                              onClick={commitEditCategory}
                              className="rounded-md border border-emerald-500/40 bg-emerald-500/15 p-1 text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-35"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              title={t('common.cancel')}
                              aria-label={t('common.cancel')}
                              onClick={cancelEditCategory}
                              className="rounded-md border border-slate-700 bg-slate-800/80 p-1 text-slate-300 hover:bg-slate-700"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              title={t('settings.appCategories.tooltip.edit')}
                              aria-label={t('settings.appCategories.tooltip.edit')}
                              onClick={() => startEditCategory(idx)}
                              className="rounded-md border border-slate-700 bg-slate-800/80 p-1 text-sky-300 hover:bg-slate-700"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === 0}
                              title={t('settings.appCategories.tooltip.moveUp')}
                              aria-label={t('settings.appCategories.tooltip.moveUp')}
                              onClick={() => handleMoveCategory(idx, -1)}
                              className="rounded-md border border-slate-700 bg-slate-800/80 p-1 text-slate-300 hover:bg-slate-700 disabled:opacity-35"
                            >
                              <ChevronUp className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === appCategories.length - 1}
                              title={t('settings.appCategories.tooltip.moveDown')}
                              aria-label={t('settings.appCategories.tooltip.moveDown')}
                              onClick={() => handleMoveCategory(idx, 1)}
                              className="rounded-md border border-slate-700 bg-slate-800/80 p-1 text-slate-300 hover:bg-slate-700 disabled:opacity-35"
                            >
                              <ChevronDown className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              title={t('settings.appCategories.tooltip.remove')}
                              aria-label={t('settings.appCategories.tooltip.remove')}
                              onClick={() => handleRemoveCategory(idx)}
                              className="rounded-md border border-rose-500/30 bg-rose-500/10 p-1 text-rose-300 hover:bg-rose-500/20"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="text-[11px] text-slate-400">{t('settings.appCategories.help')}</p>
          </div>

          {/* Standalone Homepage */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                  <Home className="h-4 w-4 text-emerald-400" />
                  {t('settings.homepage.title')}
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {t('settings.homepage.subtitle')}
                </p>
              </div>
              {settings?.homepage_enabled && settings.homepage_url && (
                <a
                  href={settings.homepage_url}
                  target="_blank"
                  rel="noreferrer"
                  title={t('settings.homepage.tooltip.openLink')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25"
                >
                  {settings.homepage_ssl_active && <Lock className="h-3 w-3" />}
                  <span className="font-mono">{settings.homepage_url}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>

            {settings?.homepage_proxy_warning && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>{settings.homepage_proxy_warning}</span>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs hover:border-slate-700">
                <input
                  type="checkbox"
                  checked={homepageEnabled}
                  onChange={(e) => setHomepageEnabled(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-emerald-500 focus:ring-emerald-500"
                />
                <div>
                  <div className="font-medium text-slate-200">
                    {t('settings.homepage.enableLabel')}
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-400">
                    {t('settings.homepage.enableHelp')}
                  </p>
                </div>
              </label>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs hover:border-slate-700">
                <input
                  type="checkbox"
                  checked={homepageRequireAuth}
                  onChange={(e) => setHomepageRequireAuth(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-sky-500 focus:ring-sky-500"
                />
                <div>
                  <div className="font-medium text-slate-200">
                    {t('settings.homepage.requireAuthLabel')}
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-400">
                    {t('settings.homepage.requireAuthHelp')}
                  </p>
                </div>
              </label>
            </div>

            {(() => {
              const effectiveBase =
                baseDomain.trim() || settings?.effective_base_domain || 'example.com';
              const defaultHomepageDomain = `apps.${effectiveBase}`;
              const rawHomepageInput = homepageDomain.trim().toLowerCase();
              const resolvedHomepagePreview = !rawHomepageInput
                ? defaultHomepageDomain
                : rawHomepageInput.includes('.')
                  ? rawHomepageInput
                  : `${rawHomepageInput}.${effectiveBase}`;
              return (
                <div>
                  <label className="mb-1 flex flex-wrap items-center gap-2 text-xs text-slate-300">
                    <span>{t('settings.homepage.domainLabel')}</span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                      {resolvedHomepagePreview}
                    </span>
                  </label>
                  <input
                    value={homepageDomain}
                    onChange={(e) => setHomepageDomain(e.target.value)}
                    placeholder={defaultHomepageDomain}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none sm:max-w-md"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">
                    {t('settings.homepage.domainHelp', {
                      example: defaultHomepageDomain,
                    })}
                  </p>
                  <p className="mt-1 text-[11px] text-slate-500">
                    {t('settings.homepage.dnsHint', {
                      domain: resolvedHomepagePreview,
                    })}
                  </p>
                </div>
              );
            })()}
          </div>

          {/* Default Site / Unknown Hosts (NPM-style) */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                  <AlertTriangle className="h-4 w-4 text-amber-400" />
                  {t('settings.fallback404.title')}
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {t('settings.fallback404.prompt')}
                </p>
              </div>
              {settings?.fallback_404_effective_target && (
                <a
                  href={settings.fallback_404_effective_target}
                  target="_blank"
                  rel="noreferrer"
                  title={t('settings.fallback404.tooltip.openTarget')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/25"
                >
                  {settings.fallback_404_ssl_active &&
                    settings.fallback_404_mode === '404' &&
                    settings.fallback_404_use_subdomain && <Lock className="h-3 w-3" />}
                  <span className="font-mono">{settings.fallback_404_effective_target}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>

            {settings?.fallback_404_warning && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>{settings.fallback_404_warning}</span>
              </div>
            )}

            {(() => {
              const effectiveBase =
                baseDomain.trim() || settings?.effective_base_domain || 'example.com';
              const builtinDomain = `404.${effectiveBase}`;
              const trimmedUrl = fallback404Url.trim();
              const modeOptions: {
                id: Fallback404Mode;
                label: string;
                desc: string;
                badge?: string;
              }[] = [
                {
                  id: '404',
                  label: t('settings.fallback404.mode404'),
                  desc: t('settings.fallback404.mode404Desc'),
                  badge: fallback404UseSubdomain ? `* → ${builtinDomain}` : 'HTTP 404',
                },
                {
                  id: '444',
                  label: t('settings.fallback404.mode444'),
                  desc: t('settings.fallback404.mode444Desc'),
                  badge: '444',
                },
                {
                  id: 'redirect',
                  label: t('settings.fallback404.modeRedirect'),
                  desc: t('settings.fallback404.modeRedirectDesc'),
                  badge: trimmedUrl ? `* → ${trimmedUrl}` : '302',
                },
                {
                  id: 'html',
                  label: t('settings.fallback404.modeHtml'),
                  desc: t('settings.fallback404.modeHtmlDesc'),
                  badge: 'HTML',
                },
              ];

              return (
                <div className="space-y-3">
                  <div>
                    <label className="mb-1 block text-xs text-slate-300">
                      {t('settings.fallback404.actionLabel')}
                    </label>
                    <select
                      value={fallback404Mode}
                      onChange={(e) => setFallback404Mode(e.target.value as Fallback404Mode)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none sm:max-w-md"
                    >
                      {modeOptions.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <p className="mt-1 text-[11px] text-slate-400">
                      {modeOptions.find((opt) => opt.id === fallback404Mode)?.desc}
                    </p>
                  </div>

                  {fallback404Mode === '404' && (
                    <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/50 p-3.5">
                      <label className="flex cursor-pointer items-start gap-2.5 text-xs">
                        <input
                          type="checkbox"
                          checked={fallback404UseSubdomain}
                          onChange={(e) => setFallback404UseSubdomain(e.target.checked)}
                          className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-sky-500 focus:ring-sky-500"
                        />
                        <div>
                          <div className="font-medium text-slate-200">
                            {t('settings.fallback404.useSubdomainLabel', {
                              domain: builtinDomain,
                            })}
                          </div>
                          <p className="mt-0.5 text-[11px] text-slate-400">
                            {t('settings.fallback404.useSubdomainHelp', {
                              domain: builtinDomain,
                            })}
                          </p>
                        </div>
                      </label>

                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-xs text-slate-300">
                            {t('settings.fallback404.titleLabel')}
                          </label>
                          <input
                            value={fallback404Title}
                            onChange={(e) => setFallback404Title(e.target.value)}
                            maxLength={120}
                            placeholder={t('settings.fallback404.titlePlaceholder')}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-xs text-slate-300">
                            {t('settings.fallback404.messageLabel')}
                          </label>
                          <input
                            value={fallback404Message}
                            onChange={(e) => setFallback404Message(e.target.value)}
                            maxLength={400}
                            placeholder={t('settings.fallback404.messagePlaceholder')}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {fallback404Mode === 'redirect' && (
                    <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3.5">
                      <label className="mb-1 flex flex-wrap items-center gap-2 text-xs text-slate-300">
                        <span>{t('settings.fallback404.urlLabel')}</span>
                        <span className="inline-flex items-center gap-1 rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                          *.{effectiveBase}
                          <ArrowRight className="h-2.5 w-2.5" />
                          {trimmedUrl || 'https://...'}
                        </span>
                      </label>
                      <input
                        required
                        value={fallback404Url}
                        onChange={(e) => setFallback404Url(e.target.value)}
                        placeholder={t('settings.fallback404.urlPlaceholderRedirect', {
                          domain: `apps.${effectiveBase}`,
                        })}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none sm:max-w-lg"
                      />
                      <p className="mt-1 text-[11px] text-slate-400">
                        {t('settings.fallback404.urlHelpRedirect')}
                      </p>
                    </div>
                  )}

                  {fallback404Mode === 'html' && (
                    <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3.5">
                      <label className="mb-1 block text-xs text-slate-300">
                        {t('settings.fallback404.htmlLabel')}
                      </label>
                      <textarea
                        rows={7}
                        value={fallback404Html}
                        onChange={(e) => setFallback404Html(e.target.value)}
                        placeholder={t('settings.fallback404.htmlPlaceholder')}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                      />
                      <p className="mt-1 text-[11px] text-slate-400">
                        {t('settings.fallback404.htmlHelp')}
                      </p>
                    </div>
                  )}

                  <p className="text-[11px] text-slate-500">
                    {t('settings.fallback404.dnsHint', { base: effectiveBase })}
                  </p>
                </div>
              );
            })()}
          </div>
          </>
          )}

          {/* Directories & Storage Paths */}
          {activeTab === 'storage' && (
          <>
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                  <FolderOpen className="h-4 w-4 text-sky-400" />
                  {t('settings.dirs.title')}
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-400">{t('settings.dirs.subtitle')}</p>
              </div>
              {settings && storageMode === 'separate' && (
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    title={t('settings.dirs.presetSeparate')}
                    onClick={() => {
                      setStacksDir('/opt/stacks');
                      setConfigsDir('/opt/configs');
                      setDataDir('/opt/data');
                    }}
                    className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                  >
                    {t('settings.dirs.presetSeparate')}
                  </button>
                  <button
                    type="button"
                    title={t('settings.dirs.presetGrouped', { root: mountedRoot || '/opt/stacks' })}
                    onClick={() => {
                      const root = mountedRoot || '/opt/stacks';
                      setStacksDir(`${root}/stacks`);
                      setConfigsDir(`${root}/configs`);
                      setDataDir(`${root}/data`);
                    }}
                    className="rounded-md border border-sky-500/40 bg-sky-500/10 px-2.5 py-1 text-[11px] font-medium text-sky-300 hover:bg-sky-500/20"
                  >
                    {t('settings.dirs.presetGrouped', { root: mountedRoot || '/opt/stacks' })}
                  </button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <button
                type="button"
                title={t('settings.dirs.modeUnifiedDesc')}
                onClick={() => setStorageMode('unified')}
                aria-pressed={storageMode === 'unified'}
                className={`rounded-lg border p-3 text-left transition ${
                  storageMode === 'unified'
                    ? 'border-sky-500/60 bg-sky-500/10'
                    : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2.5 w-2.5 rounded-full border ${
                      storageMode === 'unified'
                        ? 'border-sky-400 bg-sky-400'
                        : 'border-slate-600 bg-transparent'
                    }`}
                  />
                  <span className="text-xs font-semibold text-white">
                    {t('settings.dirs.modeUnifiedTitle')}
                  </span>
                  <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                    {t('settings.dirs.modeUnifiedBadge')}
                  </span>
                </div>
                <p className="mt-1 pl-4 text-[11px] text-slate-400">
                  {t('settings.dirs.modeUnifiedDesc')}
                </p>
              </button>

              <button
                type="button"
                title={t('settings.dirs.modeSeparateDesc')}
                onClick={() => setStorageMode('separate')}
                aria-pressed={storageMode === 'separate'}
                className={`rounded-lg border p-3 text-left transition ${
                  storageMode === 'separate'
                    ? 'border-sky-500/60 bg-sky-500/10'
                    : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2.5 w-2.5 rounded-full border ${
                      storageMode === 'separate'
                        ? 'border-sky-400 bg-sky-400'
                        : 'border-slate-600 bg-transparent'
                    }`}
                  />
                  <span className="text-xs font-semibold text-white">
                    {t('settings.dirs.modeSeparateTitle')}
                  </span>
                </div>
                <p className="mt-1 pl-4 text-[11px] text-slate-400">
                  {t('settings.dirs.modeSeparateDesc')}
                </p>
              </button>
            </div>

            {storageMode === 'unified' ? (
              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {t('settings.dirs.stacksLabel')}
                </label>
                <input
                  value={stacksDir}
                  onChange={(e) => setStacksDir(e.target.value)}
                  placeholder="/opt/stacks"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-400">
                  {t('settings.dirs.stacksHelpUnified')}
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs text-slate-300">
                    {t('settings.dirs.stacksLabel')}
                  </label>
                  <input
                    value={stacksDir}
                    onChange={(e) => setStacksDir(e.target.value)}
                    placeholder="/opt/stacks"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">{t('settings.dirs.stacksHelp')}</p>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-300">
                    {t('settings.dirs.configsLabel')}
                  </label>
                  <input
                    value={configsDir}
                    onChange={(e) => setConfigsDir(e.target.value)}
                    placeholder="/opt/configs"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">
                    {t('settings.dirs.configsHelp')}
                  </p>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-300">
                    {t('settings.dirs.dataLabel')}
                  </label>
                  <input
                    value={dataDir}
                    onChange={(e) => setDataDir(e.target.value)}
                    placeholder="/opt/data"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">{t('settings.dirs.dataHelp')}</p>
                </div>
              </div>
            )}

            {settings && (
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                  {t('settings.dirs.mountedRoot')}:{' '}
                  <strong className="font-mono text-white">{settings.mounted_stacks_root}</strong>
                </span>
              </div>
            )}

            {(isStacksPathOutsideMount || (settings && !settings.stacks_dir_mounted)) && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  {t('settings.dirs.notMountedWarning', {
                    dir: normalizedStacksInput || settings?.stacks_dir || '',
                    root: mountedRoot || '/opt/stacks',
                  })}
                </span>
              </div>
            )}
          </div>

          {/* Global .env Variables */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                  <FileKey className="h-4 w-4 text-emerald-400" />
                  {t('settings.globalEnv.title')}
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {t('settings.globalEnv.subtitle')}
                </p>
              </div>
              <button
                type="button"
                disabled={!settings}
                title={t('settings.globalEnv.insertDefaults')}
                onClick={insertDetectedDefaults}
                className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('settings.globalEnv.insertDefaults')}
              </button>
            </div>

            {settings?.detected_env && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-slate-400">
                  {t('settings.globalEnv.detectedLabel')}
                </div>
                <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                  <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                    TZ=<strong className="text-sky-300">{settings.detected_env.tz}</strong>
                  </span>
                  <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                    PUID=<strong className="text-sky-300">{settings.detected_env.puid}</strong>
                  </span>
                  <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                    PGID=<strong className="text-sky-300">{settings.detected_env.pgid}</strong>
                  </span>
                  <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                    UID=<strong className="text-sky-300">{settings.detected_env.uid}</strong>
                  </span>
                  <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                    GID=<strong className="text-sky-300">{settings.detected_env.gid}</strong>
                  </span>
                  <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                    STACKS_DIR=
                    <strong className="text-emerald-300">{settings.detected_env.stacks_dir}</strong>
                  </span>
                  {settings.detected_env.configs_dir && (
                    <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                      CONFIGS_DIR=
                      <strong className="text-emerald-300">
                        {settings.detected_env.configs_dir}
                      </strong>
                    </span>
                  )}
                  {settings.detected_env.data_dir && (
                    <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                      DATA_DIR=
                      <strong className="text-emerald-300">{settings.detected_env.data_dir}</strong>
                    </span>
                  )}
                  {settings.detected_env.base_domain && (
                    <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                      BASE_DOMAIN=
                      <strong className="text-violet-300">
                        {settings.detected_env.base_domain}
                      </strong>
                    </span>
                  )}
                </div>
              </div>
            )}

            <div>
              <label className="mb-1 block text-xs text-slate-300">
                {t('settings.globalEnv.editorLabel')}
              </label>
              <textarea
                value={globalEnv}
                onChange={(e) => setGlobalEnv(e.target.value)}
                placeholder={t('settings.globalEnv.placeholder')}
                spellCheck={false}
                rows={7}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 focus:border-sky-500 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-400">{t('settings.globalEnv.help')}</p>
            </div>
          </div>
          </>
          )}

          {activeTab === 'security' && (
            <div className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-2">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                  <Shield className="h-4 w-4 text-violet-400" />
                  {t('settings.security.title')}
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {t('settings.security.subtitle')}
                </p>
              </div>

              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                <label className="flex items-start gap-2.5 text-xs text-slate-200">
                  <input
                    type="checkbox"
                    checked={securityMgmtEnabled}
                    onChange={(e) => setSecurityMgmtEnabled(e.target.checked)}
                    className="mt-0.5"
                  />
                  <div>
                    <div className="font-medium">{t('settings.security.mgmtEnabledLabel')}</div>
                    <p className="mt-0.5 text-[11px] text-slate-400">
                      {t('settings.security.mgmtEnabledHelp')}
                    </p>
                  </div>
                </label>
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {t('settings.security.protectedPortsLabel')}
                </label>
                <input
                  value={securityProtectedPorts}
                  onChange={(e) => setSecurityProtectedPorts(e.target.value)}
                  placeholder="22, 80, 443"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none sm:max-w-md"
                />
                <p className="mt-1 text-[11px] text-slate-400">
                  {t('settings.security.protectedPortsHelp')}
                </p>
              </div>

              <div className="grid grid-cols-1 gap-3 border-t border-slate-800 pt-4 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs text-slate-300">
                    {t('settings.security.f2bBantimeLabel')}
                  </label>
                  <input
                    value={securityF2bBantime}
                    onChange={(e) => setSecurityF2bBantime(e.target.value)}
                    placeholder="1h"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-300">
                    {t('settings.security.f2bFindtimeLabel')}
                  </label>
                  <input
                    value={securityF2bFindtime}
                    onChange={(e) => setSecurityF2bFindtime(e.target.value)}
                    placeholder="10m"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-300">
                    {t('settings.security.f2bMaxretryLabel')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={1000}
                    value={securityF2bMaxretry}
                    onChange={(e) => setSecurityF2bMaxretry(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-300">
                  {t('settings.security.f2bIgnoreipLabel')}
                </label>
                <textarea
                  rows={2}
                  value={securityF2bIgnoreip}
                  onChange={(e) => setSecurityF2bIgnoreip(e.target.value)}
                  placeholder="127.0.0.1/8 ::1 172.16.0.0/12 10.0.0.0/8 192.168.0.0/16"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-400">
                  {t('settings.security.f2bIgnoreipHelp')}
                </p>
              </div>

              {/* Authelia Unified SSO (Lot 1: opt-in Forward Auth) */}
              <div className="space-y-4 border-t border-slate-800 pt-5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h4 className="flex items-center gap-2 text-sm font-semibold text-white">
                      <KeyRound className="h-4 w-4 text-sky-400" />
                      {t('settings.authelia.title')}
                    </h4>
                    <p className="mt-0.5 text-[11px] text-slate-400">
                      {t('settings.authelia.subtitle')}
                    </p>
                  </div>
                  {autheliaStatus?.enabled && (
                    <button
                      type="button"
                      disabled={autheliaSyncing || busy}
                      title={t('settings.authelia.tooltip.sync')}
                      onClick={async () => {
                        setAutheliaSyncing(true);
                        setFeedback(null);
                        try {
                          const st = await apiRequest<AutheliaStatus>('/api/authelia/sync', {
                            method: 'POST',
                          });
                          setAutheliaStatus(st);
                          setFeedback({ type: 'ok', text: t('settings.authelia.synced') });
                        } catch (err: any) {
                          setFeedback({ type: 'err', text: err?.message || String(err) });
                        } finally {
                          setAutheliaSyncing(false);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/20 disabled:opacity-50"
                    >
                      {autheliaSyncing ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5" />
                      )}
                      {t('settings.authelia.syncBtn')}
                    </button>
                  )}
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                  <label className="flex items-start gap-2.5 text-xs text-slate-200">
                    <input
                      type="checkbox"
                      checked={autheliaEnabled}
                      onChange={(e) => setAutheliaEnabled(e.target.checked)}
                      className="mt-0.5"
                    />
                    <div>
                      <div className="font-medium">{t('settings.authelia.enabledLabel')}</div>
                      <p className="mt-0.5 text-[11px] text-slate-400">
                        {t('settings.authelia.enabledHelp')}
                      </p>
                    </div>
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                      <label className="block text-xs text-slate-300">
                        {t('settings.authelia.domainLabel')}
                      </label>
                      {settings?.effective_authelia_domain && (
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                          {settings.effective_authelia_domain}
                        </span>
                      )}
                    </div>
                    <input
                      value={autheliaDomain}
                      onChange={(e) => setAutheliaDomain(e.target.value)}
                      placeholder={
                        baseDomain.trim()
                          ? `auth.${baseDomain.trim().toLowerCase()}`
                          : 'auth.example.com'
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
                    />
                    <p className="mt-1 text-[11px] text-slate-400">
                      {t('settings.authelia.domainHelp')}
                    </p>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-300">
                      {t('settings.authelia.defaultPolicyLabel')}
                    </label>
                    <select
                      value={autheliaDefaultPolicy}
                      onChange={(e) =>
                        setAutheliaDefaultPolicy(
                          e.target.value === 'two_factor' ? 'two_factor' : 'one_factor'
                        )
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                    >
                      <option value="one_factor">{t('settings.authelia.policy1fa')}</option>
                      <option value="two_factor">{t('settings.authelia.policy2fa')}</option>
                    </select>
                    <p className="mt-1 text-[11px] text-slate-400">
                      {t('settings.authelia.defaultPolicyHelp')}
                    </p>
                  </div>
                </div>

                {!baseDomain.trim() && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
                    {t('settings.authelia.baseDomainRequired')}
                  </div>
                )}

                {autheliaStatus && autheliaStatus.enabled && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          autheliaStatus.container_running
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-amber-500/15 text-amber-300'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            autheliaStatus.container_running ? 'bg-emerald-400' : 'bg-amber-400'
                          }`}
                        />
                        {autheliaStatus.container_running
                          ? t('settings.authelia.statusRunning')
                          : t('settings.authelia.statusStopped')}
                      </span>
                      <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                        {t('settings.authelia.protectedCount', {
                          count: autheliaStatus.protected_hosts_count,
                        })}
                      </span>
                      {autheliaStatus.ssl_active && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
                          <Lock className="h-3 w-3" />
                          SSL
                        </span>
                      )}
                    </div>
                    {autheliaStatus.url && (
                      <a
                        href={autheliaStatus.url}
                        target="_blank"
                        rel="noreferrer"
                        title={autheliaStatus.url}
                        className="inline-flex items-center gap-1 font-mono text-[11px] text-sky-300 hover:text-sky-200"
                      >
                        {autheliaStatus.url}
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                )}

                <p className="text-[11px] text-slate-500">{t('settings.authelia.note')}</p>
              </div>
            </div>
          )}
        </div>

        <StickyActionFooter
          left={
            feedback ? (
              <span
                className={
                  feedback.type === 'ok' ? 'font-medium text-emerald-300' : 'font-medium text-rose-300'
                }
              >
                {feedback.text}
              </span>
            ) : (
              <span className="text-slate-400">{t('settings.stickyHint')}</span>
            )
          }
        >
          <button
            type="submit"
            disabled={busy || !settings}
            title={t('common.save')}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-5 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50 sm:w-auto"
          >
            <Save className="h-4 w-4" />
            {busy ? t('settings.saving') : t('common.save')}
          </button>
        </StickyActionFooter>
      </form>
      )
      )}

      {newAdminUrl && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
          <span>{t('settings.domainMigration.openNewDeckUrl', { url: newAdminUrl })}</span>
          <a
            href={newAdminUrl}
            title={t('settings.domainMigration.tooltip.openNewDeckUrl', { url: newAdminUrl })}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1 font-semibold text-slate-950 hover:bg-emerald-400"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {newAdminUrl}
          </a>
        </div>
      )}

      {migrationInfo && (
        <DomainMigrationModal
          info={migrationInfo}
          defaultIssueSsl={Boolean(settings?.effective_ssl_email || sslEmail.trim())}
          onClose={() => setMigrationInfo(null)}
          onExecChange={setExecModal}
          onCompleted={(adminUrl) => {
            if (adminUrl) setNewAdminUrl(adminUrl);
            if (!isDifferentOriginHost(adminUrl)) {
              loadSettings();
              onSettingsSaved();
            }
          }}
        />
      )}

      {showBaseDomainConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={(ev) => {
            if (ev.target === ev.currentTarget) setShowBaseDomainConfirm(false);
          }}
        >
          <div className="flex max-h-[85dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-amber-500/40 bg-slate-900 shadow-2xl">
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>{t('settings.baseDomainChange.modalTitle')}</span>
              </h3>
              <button
                type="button"
                title={t('settings.baseDomainChange.tooltip.close')}
                aria-label={t('settings.baseDomainChange.tooltip.close')}
                onClick={() => setShowBaseDomainConfirm(false)}
                className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5 text-xs text-slate-200">
              <p>
                {t('settings.baseDomainChange.modalDesc', {
                  old: currentEffectiveBase,
                  new: nextEnteredBase,
                })}
              </p>
              <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/70 p-3 font-mono text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-400 line-through">deck.{currentEffectiveBase}</span>
                  <ArrowRight className="h-3 w-3 shrink-0 text-sky-400" />
                  <span className="font-semibold text-sky-300">deck.{nextEnteredBase}</span>
                </div>
                {homepageEnabled && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-slate-400 line-through">
                      {settings?.effective_homepage_domain || `apps.${currentEffectiveBase}`}
                    </span>
                    <ArrowRight className="h-3 w-3 shrink-0 text-emerald-400" />
                    <span className="font-semibold text-emerald-300">
                      apps.{nextEnteredBase}
                    </span>
                  </div>
                )}
              </div>
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
                {t('settings.baseDomainChange.dnsHint', { new: nextEnteredBase })}
              </div>
              <div className="space-y-1 rounded-lg border border-slate-800 bg-slate-950 p-2.5 text-[11px] text-slate-400">
                <div>{t('settings.baseDomainChange.sshRecoveryHint')}</div>
                <code className="block overflow-x-auto font-mono text-sky-300">
                  docker exec -it stackydeck stackydeck recover-domain deck.{nextEnteredBase}
                </code>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
              <button
                type="button"
                title={t('settings.baseDomainChange.tooltip.cancel')}
                onClick={() => setShowBaseDomainConfirm(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                {t('settings.baseDomainChange.cancel')}
              </button>
              <button
                type="button"
                disabled={busy}
                title={t('settings.baseDomainChange.tooltip.confirm', { new: nextEnteredBase })}
                onClick={performSave}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {t('settings.baseDomainChange.confirm', { new: nextEnteredBase })}
              </button>
            </div>
          </div>
        </div>
      )}

      {redirectingUrl && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div className="w-full max-w-md space-y-4 rounded-xl border border-emerald-500/40 bg-slate-900 p-6 text-center shadow-2xl">
            <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-400">
              <Loader2 className="h-6 w-6 animate-spin" />
            </div>
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-white">
                {t('settings.baseDomainChange.redirectTitle')}
              </h3>
              <p className="text-xs text-slate-300">
                {t('settings.baseDomainChange.redirectDesc', { url: redirectingUrl })}
              </p>
            </div>
            <a
              href={redirectingUrl}
              title={t('settings.baseDomainChange.tooltip.openNow', { url: redirectingUrl })}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {t('settings.baseDomainChange.openNow')} ({redirectingUrl})
            </a>
          </div>
        </div>
      )}

      {execModal && <ExecutionOutputModal state={execModal} onClose={() => setExecModal(null)} />}
    </div>
  );
}
