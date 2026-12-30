import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Globe,
  RefreshCw,
  Shield,
  X,
} from 'lucide-react';
import { apiRequest } from '../api';
import type { ExecutionOutputState } from './ExecutionOutputModal';
import { useI18n } from '../i18n';
import type { BaseDomainMigrationInfo, MigrateBaseDomainResponse } from '../types';

function isDifferentOriginHost(urlStr?: string | null): boolean {
  if (!urlStr) return false;
  try {
    return new URL(urlStr).host.toLowerCase() !== window.location.host.toLowerCase();
  } catch {
    return false;
  }
}

export default function DomainMigrationModal({
  info,
  defaultIssueSsl,
  onClose,
  onExecChange,
  onCompleted,
}: {
  info: BaseDomainMigrationInfo;
  defaultIssueSsl: boolean;
  onClose: () => void;
  onExecChange: (state: ExecutionOutputState) => void;
  onCompleted: (newAdminUrl?: string | null) => void;
}) {
  const { t } = useI18n();
  const protectedPending = info.protected_pending ?? [];
  const [selectedProtectedIds, setSelectedProtectedIds] = useState<number[]>(() =>
    protectedPending.map((c) => c.host_id)
  );
  const [selectedAppIds, setSelectedAppIds] = useState<number[]>(() =>
    info.app_candidates.map((c) => c.host_id)
  );
  const [issueSsl, setIssueSsl] = useState(defaultIssueSsl);
  const [includeProtectedSsl, setIncludeProtectedSsl] = useState(true);

  const hasAnyProtected =
    info.protected_updated.length > 0 || selectedProtectedIds.length > 0;
  const totalSelected = selectedProtectedIds.length + selectedAppIds.length;
  const canConfirm =
    totalSelected > 0 || (issueSsl && includeProtectedSsl && hasAnyProtected);

  const handleRun = async () => {
    const hostIds = [...selectedProtectedIds, ...selectedAppIds];
    const includeProtectedHosts = selectedProtectedIds.length > 0;
    onClose();
    onExecChange({
      title: t('settings.domainMigration.title'),
      command: `POST /api/proxy/migrate-base-domain (${info.old_base_domain} -> ${info.new_base_domain})`,
      status: 'running',
      output: '',
      runningHint: t('settings.domainMigration.runningHint'),
    });
    try {
      const res = await apiRequest<MigrateBaseDomainResponse>('/api/proxy/migrate-base-domain', {
        method: 'POST',
        body: JSON.stringify({
          old_base_domain: info.old_base_domain,
          new_base_domain: info.new_base_domain,
          host_ids: hostIds,
          include_protected_hosts: includeProtectedHosts,
          issue_ssl: issueSsl,
          include_protected_ssl: includeProtectedSsl,
        }),
      });
      const switchedHost = isDifferentOriginHost(res.new_admin_url);
      const output =
        switchedHost && res.new_admin_url
          ? `${res.output ? `${res.output}\n\n` : ''}${t('settings.domainMigration.redirectingNotice', { url: res.new_admin_url })}`
          : res.output;
      onExecChange({
        title: t('settings.domainMigration.title'),
        command: `POST /api/proxy/migrate-base-domain (${info.old_base_domain} -> ${info.new_base_domain})`,
        status: res.ok ? 'ok' : 'err',
        output,
        actionLink:
          switchedHost && res.new_admin_url
            ? {
                label: t('settings.domainMigration.openNewDeckNow', { url: res.new_admin_url }),
                href: res.new_admin_url,
                title: t('settings.domainMigration.tooltip.openNewDeckUrl', {
                  url: res.new_admin_url,
                }),
              }
            : undefined,
      });
      onCompleted(res.new_admin_url);
      if (switchedHost && res.new_admin_url) {
        const target = res.new_admin_url;
        window.setTimeout(() => {
          window.location.assign(target);
        }, 3000);
      }
    } catch (err: any) {
      onExecChange({
        title: t('settings.domainMigration.title'),
        command: `POST /api/proxy/migrate-base-domain (${info.old_base_domain} -> ${info.new_base_domain})`,
        status: 'err',
        output: err?.message || String(err),
      });
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[85dvh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Globe className="h-4 w-4 shrink-0 text-sky-400" />
              <span>{t('settings.domainMigration.title')}</span>
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-400">
              {t('settings.domainMigration.subtitle', {
                old: info.old_base_domain,
                new: info.new_base_domain,
              })}
            </p>
          </div>
          <button
            type="button"
            title={t('settings.domainMigration.tooltip.close')}
            aria-label={t('settings.domainMigration.tooltip.close')}
            onClick={onClose}
            className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          {info.protected_updated.length > 0 && (
            <div className="space-y-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3">
              <div className="flex items-center gap-2 font-semibold text-emerald-300">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>{t('settings.domainMigration.protectedTitle')}</span>
              </div>
              <p className="text-[11px] text-emerald-100/80">
                {t('settings.domainMigration.protectedDesc')}
              </p>
              <div className="space-y-1.5 pt-1">
                {info.protected_updated.map((item) => (
                  <div
                    key={`prot-upd-${item.host_id}-${item.new_domains.join(',')}`}
                    className="flex flex-wrap items-center gap-2 rounded-md border border-emerald-500/20 bg-slate-950/60 px-2.5 py-1.5 font-mono text-[11px]"
                  >
                    <span className="text-slate-400 line-through">
                      {item.old_domains.join(', ')}
                    </span>
                    <ArrowRight className="h-3 w-3 shrink-0 text-emerald-400" />
                    <span className="font-semibold text-emerald-300">
                      {item.new_domains.join(', ')}
                    </span>
                    <span className="ml-auto text-[10px] text-slate-500">
                      → {item.forward_target}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {protectedPending.length > 0 && (
            <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
              <div className="flex items-center gap-2 font-semibold text-amber-300">
                <Shield className="h-4 w-4 shrink-0" />
                <span>
                  {t('settings.domainMigration.protectedPendingTitle', {
                    count: protectedPending.length,
                  })}
                </span>
              </div>
              <p className="text-[11px] text-amber-100/80">
                {t('settings.domainMigration.protectedPendingDesc')}
              </p>
              <div className="space-y-1.5 pt-1">
                {protectedPending.map((cand) => {
                  const checked = selectedProtectedIds.includes(cand.host_id);
                  return (
                    <label
                      key={`prot-pend-${cand.host_id}`}
                      className={`flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 transition ${
                        checked
                          ? 'border-amber-500/50 bg-slate-950/80'
                          : 'border-slate-800 bg-slate-950/50 hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setSelectedProtectedIds((prev) =>
                            e.target.checked
                              ? [...prev, cand.host_id]
                              : prev.filter((id) => id !== cand.host_id)
                          )
                        }
                        className="h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
                      />
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 font-mono text-[11px]">
                        <span className="truncate text-slate-400 line-through">
                          {cand.old_domains.join(', ')}
                        </span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-amber-400" />
                        <span className="truncate font-semibold text-amber-200">
                          {cand.new_domains.join(', ')}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-[10px] text-slate-500">
                        → {cand.forward_target}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-200">
                {t('settings.domainMigration.appsTitle', {
                  count: info.app_candidates.length,
                })}
              </span>
              {info.app_candidates.length > 0 && (
                <button
                  type="button"
                  title={t('settings.domainMigration.tooltip.selectAll')}
                  onClick={() =>
                    setSelectedAppIds(
                      selectedAppIds.length === info.app_candidates.length
                        ? []
                        : info.app_candidates.map((c) => c.host_id)
                    )
                  }
                  className="rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-sky-300 hover:bg-slate-700"
                >
                  {selectedAppIds.length === info.app_candidates.length
                    ? t('settings.domainMigration.deselectAll')
                    : t('settings.domainMigration.selectAll')}
                </button>
              )}
            </div>

            {info.app_candidates.length === 0 ? (
              <p className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-[11px] text-slate-400">
                {t('settings.domainMigration.appsEmpty', {
                  old: info.old_base_domain,
                })}
              </p>
            ) : (
              <div className="space-y-1.5">
                {info.app_candidates.map((cand) => {
                  const checked = selectedAppIds.includes(cand.host_id);
                  return (
                    <label
                      key={cand.host_id}
                      className={`flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 transition ${
                        checked
                          ? 'border-sky-500/40 bg-sky-500/10'
                          : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setSelectedAppIds((prev) =>
                            e.target.checked
                              ? [...prev, cand.host_id]
                              : prev.filter((id) => id !== cand.host_id)
                          )
                        }
                        className="h-4 w-4 rounded border-slate-600 bg-slate-800 text-sky-500 focus:ring-sky-500"
                      />
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 font-mono text-[11px]">
                        <span className="truncate text-slate-400 line-through">
                          {cand.old_domains.join(', ')}
                        </span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-sky-400" />
                        <span className="truncate font-semibold text-white">
                          {cand.new_domains.join(', ')}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-[10px] text-slate-500">
                        → {cand.forward_target}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                checked={issueSsl}
                onChange={(e) => setIssueSsl(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-emerald-500 focus:ring-emerald-500"
              />
              <div>
                <div className="font-medium text-slate-200">
                  {t('settings.domainMigration.issueSslLabel')}
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {t('settings.domainMigration.issueSslHelp', {
                    new: info.new_base_domain,
                  })}
                </p>
              </div>
            </label>
            {issueSsl && hasAnyProtected && (
              <label className="flex cursor-pointer items-center gap-2.5 pl-6 text-[11px] text-slate-300">
                <input
                  type="checkbox"
                  checked={includeProtectedSsl}
                  onChange={(e) => setIncludeProtectedSsl(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-800 text-emerald-500 focus:ring-emerald-500"
                />
                <span>{t('settings.domainMigration.includeProtectedSslLabel')}</span>
              </label>
            )}
          </div>

          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span>
              {t('settings.domainMigration.dnsWarning', {
                new: info.new_base_domain,
              })}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
          <button
            type="button"
            title={t('settings.domainMigration.tooltip.cancel')}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            {t('settings.domainMigration.cancel')}
          </button>
          <button
            type="button"
            disabled={!canConfirm}
            title={t('settings.domainMigration.tooltip.confirm')}
            onClick={handleRun}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {totalSelected > 0
              ? t('settings.domainMigration.confirm', { count: totalSelected })
              : t('settings.domainMigration.confirmSslOnly')}
          </button>
        </div>
      </div>
    </div>
  );
}
