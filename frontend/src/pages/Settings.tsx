import React, { useEffect, useState } from 'react';
import {
  Save,
  Server,
  Globe,
  Database,
  Shield,
  RefreshCw,
  KeyRound,
  ArrowUpCircle,
  FolderOpen,
  FileKey,
  AlertTriangle,
  Plus,
  Settings as SettingsIcon,
} from 'lucide-react';
import { apiRequest } from '../api';
import { useI18n } from '../i18n';
import type { AppSettings, UpdateInfo } from '../types';

export default function Settings({
  username,
  updateInfo,
  checkingUpdate,
  onCheckUpdate,
  onOpenUpdateModal,
  onOpenPwdModal,
  onSettingsSaved,
}: {
  username: string | null;
  updateInfo: UpdateInfo | null;
  checkingUpdate: boolean;
  onCheckUpdate: (force: boolean) => void;
  onOpenUpdateModal: () => void;
  onOpenPwdModal: () => void;
  onSettingsSaved: () => void;
}) {
  const { locale, setLocale, t } = useI18n();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [serverName, setServerName] = useState('');
  const [baseDomain, setBaseDomain] = useState('');
  const [sslEmail, setSslEmail] = useState('');
  const [retentionHours, setRetentionHours] = useState(168);
  const [stacksDir, setStacksDir] = useState('');
  const [configsDir, setConfigsDir] = useState('');
  const [dataDir, setDataDir] = useState('');
  const [globalEnv, setGlobalEnv] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadSettings = async () => {
    try {
      const data = await apiRequest<AppSettings>('/api/settings');
      setSettings(data);
      setServerName(data.server_name);
      setBaseDomain(data.base_domain);
      setSslEmail(data.ssl_email);
      setRetentionHours(data.metrics_retention_hours);
      setStacksDir(data.stacks_dir);
      setConfigsDir(data.configs_dir);
      setDataDir(data.data_dir);
      setGlobalEnv(data.global_env);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    }
  };

  useEffect(() => {
    loadSettings();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const updated = await apiRequest<AppSettings>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          server_name: serverName,
          base_domain: baseDomain,
          ssl_email: sslEmail,
          metrics_retention_hours: Number(retentionHours),
          stacks_dir: stacksDir,
          configs_dir: configsDir,
          data_dir: dataDir,
          global_env: globalEnv,
        }),
      });
      setSettings(updated);
      setServerName(updated.server_name);
      setBaseDomain(updated.base_domain);
      setSslEmail(updated.ssl_email);
      setRetentionHours(updated.metrics_retention_hours);
      setStacksDir(updated.stacks_dir);
      setConfigsDir(updated.configs_dir);
      setDataDir(updated.data_dir);
      setGlobalEnv(updated.global_env);
      setFeedback({ type: 'ok', text: t('settings.saved') });
      onSettingsSaved();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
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

  return (
    <div className="space-y-5">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
          <SettingsIcon className="h-5 w-5 text-sky-400" />
          {t('settings.title')}
        </h2>
        <p className="text-xs text-slate-400">{t('settings.subtitle')}</p>
      </div>

      {feedback && (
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

      <form onSubmit={handleSave} className="space-y-4">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {/* Server & Identity */}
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
          </div>

          {/* Interface, Security & Updates */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Shield className="h-4 w-4 text-amber-400" />
              {t('settings.account.title')}
            </h3>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs">
              <span className="text-slate-300">{t('settings.account.language')}</span>
              <div className="inline-flex rounded-md border border-slate-700 bg-slate-950 p-0.5 font-semibold">
                <button
                  type="button"
                  onClick={() => setLocale('en')}
                  className={`rounded px-2.5 py-1 transition ${
                    locale === 'en'
                      ? 'bg-sky-500/25 text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  English
                </button>
                <button
                  type="button"
                  onClick={() => setLocale('fr')}
                  className={`rounded px-2.5 py-1 transition ${
                    locale === 'fr'
                      ? 'bg-sky-500/25 text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Français
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs">
              <span className="truncate font-medium text-slate-300">{username || '—'}</span>
              <button
                type="button"
                onClick={onOpenPwdModal}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-slate-200 hover:bg-slate-700"
              >
                <KeyRound className="h-3.5 w-3.5" />
                {t('shell.auth.changePassword')}
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs">
              <div className="flex items-center gap-2">
                <span className="font-mono text-slate-200">
                  v{updateInfo?.current_version ?? settings?.app_version ?? '—'}
                </span>
                {updateInfo?.update_available && updateInfo.latest_version && (
                  <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                    → v{updateInfo.latest_version}
                  </span>
                )}
              </div>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  disabled={checkingUpdate}
                  onClick={() => onCheckUpdate(true)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${checkingUpdate ? 'animate-spin' : ''}`} />
                  {t('shell.update.checkNow')}
                </button>
                <button
                  type="button"
                  onClick={onOpenUpdateModal}
                  className="inline-flex items-center gap-1 rounded-md bg-sky-600 px-2.5 py-1 font-medium text-white hover:bg-sky-500"
                >
                  <ArrowUpCircle className="h-3 w-3" />
                  {t('settings.account.updates')}
                </button>
              </div>
            </div>
          </div>

          {/* Directories & Storage Paths */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                  <FolderOpen className="h-4 w-4 text-sky-400" />
                  {t('settings.dirs.title')}
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-400">{t('settings.dirs.subtitle')}</p>
              </div>
              {settings && (
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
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
                <p className="mt-1 text-[11px] text-slate-400">{t('settings.dirs.configsHelp')}</p>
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
                  <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                    CONFIGS_DIR=
                    <strong className="text-emerald-300">
                      {settings.detected_env.configs_dir}
                    </strong>
                  </span>
                  <span className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300">
                    DATA_DIR=
                    <strong className="text-emerald-300">{settings.detected_env.data_dir}</strong>
                  </span>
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
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={busy || !settings}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50 sm:w-auto"
          >
            <Save className="h-4 w-4" />
            {busy ? t('settings.saving') : t('common.save')}
          </button>
        </div>
      </form>
    </div>
  );
}
