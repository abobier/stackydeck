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
        }),
      });
      setSettings(updated);
      setServerName(updated.server_name);
      setBaseDomain(updated.base_domain);
      setSslEmail(updated.ssl_email);
      setRetentionHours(updated.metrics_retention_hours);
      setFeedback({ type: 'ok', text: t('settings.saved') });
      onSettingsSaved();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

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
