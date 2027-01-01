import React, { useEffect, useState } from 'react';
import {
  Archive,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Download,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import { apiRequest, formatBytes } from '../api';
import LoadingSpinner from './LoadingSpinner';
import { getDateLocale, useI18n } from '../i18n';
import type {
  BackupRecord,
  BackupScheduleMode,
  BackupsOverviewResponse,
  StackSummary,
} from '../types';

export default function BackupsPanel({
  stacks,
  onStacksChanged,
}: {
  stacks: StackSummary[];
  onStacksChanged?: () => void;
}) {
  const { locale, t } = useI18n();
  const [data, setData] = useState<BackupsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [runTarget, setRunTarget] = useState<string>('__all__');
  const [historyFilter, setHistoryFilter] = useState<string>('__all__');
  const [showSchedule, setShowSchedule] = useState(false);

  // Schedule form state
  const [schedEnabled, setSchedEnabled] = useState(false);
  const [schedMode, setSchedMode] = useState<BackupScheduleMode>('daily');
  const [schedHour, setSchedHour] = useState(3);
  const [schedMinute, setSchedMinute] = useState(0);
  const [schedWeekday, setSchedWeekday] = useState(0);
  const [schedCron, setSchedCron] = useState('0 3 * * *');
  const [schedRetention, setSchedRetention] = useState(7);
  const [schedAllStacks, setSchedAllStacks] = useState(true);
  const [schedSelectedStacks, setSchedSelectedStacks] = useState<string[]>([]);
  const [schedBackupDir, setSchedBackupDir] = useState('');

  // Restore modal state
  const [restoreTarget, setRestoreTarget] = useState<BackupRecord | null>(null);
  const [restoreRedeploy, setRestoreRedeploy] = useState(true);

  const loadBackups = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<BackupsOverviewResponse>('/api/backups', {
        cache: 'no-store',
      });
      setData(res);
      setSchedEnabled(res.schedule.enabled);
      setSchedMode(res.schedule.mode);
      setSchedHour(res.schedule.hour);
      setSchedMinute(res.schedule.minute);
      setSchedWeekday(res.schedule.weekday);
      setSchedCron(res.schedule.cron_expression || '0 3 * * *');
      setSchedRetention(res.schedule.retention_count);
      setSchedAllStacks(res.schedule.selected_stacks.length === 0);
      setSchedSelectedStacks(res.schedule.selected_stacks);
      setSchedBackupDir(res.schedule.backup_dir || '');
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadBackups();
  }, []);

  const handleRunBackup = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        created: BackupRecord[];
        errors: string[];
      }>('/api/backups/run', {
        method: 'POST',
        body: JSON.stringify({
          stack: runTarget === '__all__' ? undefined : runTarget,
        }),
      });
      if (res.errors.length > 0) {
        setFeedback({
          type: 'err',
          text: t('backups.runPartial', {
            count: res.created.length,
            errors: res.errors.join('\n'),
          }),
        });
      } else {
        setFeedback({
          type: 'ok',
          text: t('backups.runSuccess', { count: res.created.length }),
        });
      }
      await loadBackups();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/backups/schedule', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: schedEnabled,
          mode: schedMode,
          hour: Number(schedHour),
          minute: Number(schedMinute),
          weekday: Number(schedWeekday),
          cron_expression: schedCron.trim(),
          retention_count: Number(schedRetention),
          selected_stacks: schedAllStacks ? [] : schedSelectedStacks,
          backup_dir: schedBackupDir.trim(),
        }),
      });
      setFeedback({ type: 'ok', text: t('backups.scheduleSaved') });
      await loadBackups();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (!restoreTarget) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        stack_name: string;
        redeployed: boolean;
        redeploy_warning?: string | null;
      }>(`/api/backups/${restoreTarget.id}/restore`, {
        method: 'POST',
        body: JSON.stringify({ redeploy: restoreRedeploy }),
      });
      if (res.redeploy_warning) {
        setFeedback({
          type: 'err',
          text: t('backups.restoreWithWarning', {
            stack: res.stack_name,
            warning: res.redeploy_warning,
          }),
        });
      } else {
        setFeedback({
          type: 'ok',
          text: res.redeployed
            ? t('backups.restoreAndRedeployed', { stack: res.stack_name })
            : t('backups.restoreSuccess', { stack: res.stack_name }),
        });
      }
      setRestoreTarget(null);
      onStacksChanged?.();
      await loadBackups();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (r: BackupRecord) => {
    if (!window.confirm(t('backups.confirmDelete', { filename: r.filename }))) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/backups/${r.id}`, { method: 'DELETE' });
      setFeedback({ type: 'ok', text: t('backups.deleted', { filename: r.filename }) });
      await loadBackups();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const toggleStackSelection = (name: string) => {
    setSchedSelectedStacks((prev) =>
      prev.includes(name) ? prev.filter((s) => s !== name) : [...prev, name]
    );
  };

  const dateLocale = getDateLocale(locale);
  const allRecords = data?.records ?? [];
  const filteredRecords =
    historyFilter === '__all__'
      ? allRecords
      : allRecords.filter((r) => r.stack_name === historyFilter);
  const stackNamesInHistory = Array.from(
    new Set([...stacks.map((s) => s.name), ...allRecords.map((r) => r.stack_name)])
  ).sort();

  const weekdayOptions = [
    { value: 1, label: t('backups.weekday.1') },
    { value: 2, label: t('backups.weekday.2') },
    { value: 3, label: t('backups.weekday.3') },
    { value: 4, label: t('backups.weekday.4') },
    { value: 5, label: t('backups.weekday.5') },
    { value: 6, label: t('backups.weekday.6') },
    { value: 0, label: t('backups.weekday.0') },
  ];

  const formatTimestamp = (ts: number) =>
    new Date(ts * 1000).toLocaleString(dateLocale, {
      dateStyle: 'short',
      timeStyle: 'short',
    });

  return (
    <div className="space-y-4">
      {/* Summary cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
          <div className="text-[11px] text-slate-400">{t('backups.kpi.count')}</div>
          <div className="mt-1 font-mono text-xl font-bold text-white">
            {allRecords.filter((r) => r.status === 'ok').length}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
          <div className="text-[11px] text-slate-400">{t('backups.kpi.totalSize')}</div>
          <div className="mt-1 font-mono text-xl font-bold text-sky-300">
            {formatBytes(data?.total_size_bytes ?? 0, locale)}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
          <div className="text-[11px] text-slate-400">{t('backups.kpi.nextRun')}</div>
          <div className="mt-1 truncate text-xs font-semibold text-emerald-300">
            {data?.next_run_at
              ? formatTimestamp(data.next_run_at)
              : t('backups.scheduleDisabled')}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
          <div className="flex items-center gap-1 text-[11px] text-slate-400">
            <HardDrive className="h-3 w-3" />
            {t('backups.kpi.directory')}
          </div>
          <div
            className="mt-1 truncate font-mono text-[11px] text-slate-200"
            title={data?.effective_backup_dir || ''}
          >
            {data?.effective_backup_dir || '—'}
          </div>
        </div>
      </div>

      {/* Feedback */}
      {feedback && (
        <div
          className={`flex items-start justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
          }`}
        >
          <span className="whitespace-pre-wrap">{feedback.text}</span>
          <button
            type="button"
            title={t('common.close')}
            onClick={() => setFeedback(null)}
            className="shrink-0 opacity-75 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Manual backup bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/70 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={runTarget}
            onChange={(e) => setRunTarget(e.target.value)}
            disabled={busy}
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
          >
            <option value="__all__">{t('backups.allStacks')}</option>
            {stacks.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={busy || stacks.length === 0}
            title={t('backups.tooltip.runNow')}
            onClick={handleRunBackup}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Archive className="h-3.5 w-3.5" />
            )}
            {t('backups.runNowBtn')}
          </button>
        </div>
        <button
          type="button"
          disabled={loading || busy}
          title={t('backups.tooltip.refresh')}
          onClick={loadBackups}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          {t('common.refresh')}
        </button>
      </div>

      {/* Collapsible Automatic Schedule & Retention */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70">
        <button
          type="button"
          title={t('backups.tooltip.toggleSchedule')}
          onClick={() => setShowSchedule((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
        >
          <div className="flex flex-wrap items-center gap-2">
            <CalendarClock className="h-4 w-4 text-emerald-400" />
            <span className="text-xs font-semibold text-white">
              {t('backups.scheduleTitle')}
            </span>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                schedEnabled
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : 'bg-slate-800 text-slate-400'
              }`}
            >
              {schedEnabled ? t('backups.enabled') : t('backups.disabled')}
            </span>
          </div>
          {showSchedule ? (
            <ChevronUp className="h-4 w-4 shrink-0 text-slate-400" />
          ) : (
            <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
          )}
        </button>

        {showSchedule && (
          <form
            onSubmit={handleSaveSchedule}
            className="space-y-4 border-t border-slate-800 p-4 text-xs"
          >
            <label className="flex items-center gap-2 font-medium text-slate-200">
              <input
                type="checkbox"
                checked={schedEnabled}
                onChange={(e) => setSchedEnabled(e.target.checked)}
              />
              {t('backups.scheduleEnableLabel')}
            </label>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label className="mb-1 block text-slate-400">{t('backups.modeLabel')}</label>
                <select
                  value={schedMode}
                  onChange={(e) => setSchedMode(e.target.value as BackupScheduleMode)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
                >
                  <option value="hourly">{t('backups.mode.hourly')}</option>
                  <option value="daily">{t('backups.mode.daily')}</option>
                  <option value="weekly">{t('backups.mode.weekly')}</option>
                  <option value="cron">{t('backups.mode.cron')}</option>
                </select>
              </div>

              {schedMode !== 'cron' && (
                <div>
                  <label className="mb-1 block text-slate-400">{t('backups.minuteLabel')}</label>
                  <input
                    type="number"
                    min={0}
                    max={59}
                    value={schedMinute}
                    onChange={(e) => setSchedMinute(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-xs text-white"
                  />
                </div>
              )}

              {(schedMode === 'daily' || schedMode === 'weekly') && (
                <div>
                  <label className="mb-1 block text-slate-400">{t('backups.hourLabel')}</label>
                  <input
                    type="number"
                    min={0}
                    max={23}
                    value={schedHour}
                    onChange={(e) => setSchedHour(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-xs text-white"
                  />
                </div>
              )}

              {schedMode === 'weekly' && (
                <div>
                  <label className="mb-1 block text-slate-400">{t('backups.weekdayLabel')}</label>
                  <select
                    value={schedWeekday}
                    onChange={(e) => setSchedWeekday(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
                  >
                    {weekdayOptions.map((w) => (
                      <option key={w.value} value={w.value}>
                        {w.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {schedMode === 'cron' && (
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-slate-400">{t('backups.cronLabel')}</label>
                  <input
                    required
                    value={schedCron}
                    onChange={(e) => setSchedCron(e.target.value)}
                    placeholder="0 3 * * *"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-xs text-white"
                  />
                </div>
              )}

              <div>
                <label className="mb-1 block text-slate-400">{t('backups.retentionLabel')}</label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={schedRetention}
                  onChange={(e) => setSchedRetention(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-xs text-white"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-slate-400">{t('backups.directoryLabel')}</label>
              <input
                value={schedBackupDir}
                onChange={(e) => setSchedBackupDir(e.target.value)}
                placeholder={`${data?.effective_backup_dir || '/opt/stacks/.backups'}`}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white sm:max-w-md"
              />
              <p className="mt-1 text-[11px] text-slate-400">{t('backups.directoryHelp')}</p>
            </div>

            <div className="space-y-2">
              <label className="flex items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={schedAllStacks}
                  onChange={(e) => setSchedAllStacks(e.target.checked)}
                />
                {t('backups.scopeAllStacks')}
              </label>
              {!schedAllStacks && stacks.length > 0 && (
                <div className="flex flex-wrap gap-2 pl-6">
                  {stacks.map((s) => (
                    <label
                      key={s.name}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 font-mono text-[11px] text-slate-200"
                    >
                      <input
                        type="checkbox"
                        checked={schedSelectedStacks.includes(s.name)}
                        onChange={() => toggleStackSelection(s.name)}
                      />
                      {s.name}
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busy}
                title={t('backups.tooltip.saveSchedule')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {t('backups.saveScheduleBtn')}
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Backup history */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">
            {t('backups.historyTitle')} ({filteredRecords.length})
          </h3>
          {stackNamesInHistory.length > 0 && (
            <select
              value={historyFilter}
              onChange={(e) => setHistoryFilter(e.target.value)}
              className="rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-200"
            >
              <option value="__all__">{t('backups.filterAll')}</option>
              {stackNamesInHistory.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </div>

        {loading && !data ? (
          <LoadingSpinner />
        ) : filteredRecords.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">{t('backups.empty')}</div>
        ) : (
          <>
            {/* Mobile cards */}
            <div className="divide-y divide-slate-800/70 lg:hidden">
              {filteredRecords.map((r) => (
                <div key={r.id} className="space-y-2 p-3.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-white">{r.stack_name}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        r.status === 'ok'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-rose-500/15 text-rose-300'
                      }`}
                    >
                      {r.status === 'ok' ? t('backups.statusOk') : t('backups.statusError')}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
                    <span>{formatTimestamp(r.created_at)}</span>
                    <span>
                      {r.trigger_type === 'scheduled'
                        ? t('backups.triggerScheduled')
                        : t('backups.triggerManual')}
                    </span>
                    <span className="font-mono text-sky-300">
                      {r.status === 'ok' ? formatBytes(r.size_bytes, locale) : '—'}
                    </span>
                  </div>
                  {r.error_message && (
                    <div className="rounded bg-rose-500/10 p-2 font-mono text-[11px] text-rose-300">
                      {r.error_message}
                    </div>
                  )}
                  <div className="flex justify-end gap-1.5">
                    {r.status === 'ok' && (
                      <>
                        <a
                          href={`/api/backups/${r.id}/download`}
                          download={r.filename}
                          title={t('backups.tooltip.download')}
                          className="rounded-md bg-sky-600/20 p-2 text-sky-300 hover:bg-sky-600/30"
                        >
                          <Download className="h-4 w-4" />
                        </a>
                        <button
                          type="button"
                          disabled={busy}
                          title={t('backups.tooltip.restore')}
                          onClick={() => {
                            setRestoreTarget(r);
                            setRestoreRedeploy(true);
                          }}
                          className="rounded-md bg-amber-600/20 p-2 text-amber-300 hover:bg-amber-600/30 disabled:opacity-50"
                        >
                          <RotateCcw className="h-4 w-4" />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      title={t('backups.tooltip.delete')}
                      onClick={() => handleDelete(r)}
                      className="rounded-md bg-rose-600/20 p-2 text-rose-400 hover:bg-rose-600/30 disabled:opacity-50"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Desktop table */}
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 uppercase text-slate-400">
                  <tr>
                    <th className="px-4 py-2.5">{t('backups.colStack')}</th>
                    <th className="px-4 py-2.5">{t('backups.colDate')}</th>
                    <th className="px-4 py-2.5">{t('backups.colTrigger')}</th>
                    <th className="px-4 py-2.5">{t('backups.colSize')}</th>
                    <th className="px-4 py-2.5">{t('backups.colStatus')}</th>
                    <th className="px-4 py-2.5 text-right">{t('proxy.colActions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredRecords.map((r) => (
                    <tr key={r.id} className="hover:bg-slate-800/40">
                      <td className="px-4 py-2.5">
                        <div className="font-mono font-semibold text-white">{r.stack_name}</div>
                        <div className="truncate font-mono text-[10px] text-slate-500">
                          {r.filename}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-slate-300">
                        {formatTimestamp(r.created_at)}
                      </td>
                      <td className="px-4 py-2.5">
                        <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
                          {r.trigger_type === 'scheduled'
                            ? t('backups.triggerScheduled')
                            : t('backups.triggerManual')}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-sky-300">
                        {r.status === 'ok' ? formatBytes(r.size_bytes, locale) : '—'}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          title={r.error_message || undefined}
                          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            r.status === 'ok'
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-rose-500/15 text-rose-300'
                          }`}
                        >
                          {r.status === 'ok' ? t('backups.statusOk') : t('backups.statusError')}
                        </span>
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex justify-end gap-1.5">
                          {r.status === 'ok' && (
                            <>
                              <a
                                href={`/api/backups/${r.id}/download`}
                                download={r.filename}
                                title={t('backups.tooltip.download')}
                                className="rounded-md bg-sky-600/20 p-1.5 text-sky-300 hover:bg-sky-600/30"
                              >
                                <Download className="h-3.5 w-3.5" />
                              </a>
                              <button
                                type="button"
                                disabled={busy}
                                title={t('backups.tooltip.restore')}
                                onClick={() => {
                                  setRestoreTarget(r);
                                  setRestoreRedeploy(true);
                                }}
                                className="rounded-md bg-amber-600/20 p-1.5 text-amber-300 hover:bg-amber-600/30 disabled:opacity-50"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            disabled={busy}
                            title={t('backups.tooltip.delete')}
                            onClick={() => handleDelete(r)}
                            className="rounded-md bg-rose-600/20 p-1.5 text-rose-400 hover:bg-rose-600/30 disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Restore confirmation modal */}
      {restoreTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <div className="flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                <RotateCcw className="h-4 w-4 text-amber-400" />
                {t('backups.restoreModalTitle', { stack: restoreTarget.stack_name })}
              </h3>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setRestoreTarget(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs sm:p-5">
              <p className="text-slate-300">
                {t('backups.restoreModalBody', {
                  stack: restoreTarget.stack_name,
                  date: formatTimestamp(restoreTarget.created_at),
                })}
              </p>
              <div className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-[11px] text-sky-300">
                {restoreTarget.filename}
              </div>
              <label className="flex items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={restoreRedeploy}
                  onChange={(e) => setRestoreRedeploy(e.target.checked)}
                />
                <span>{t('backups.restoreRedeployLabel')}</span>
              </label>
            </div>
            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                disabled={busy}
                title={t('common.cancel')}
                onClick={() => setRestoreTarget(null)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={busy}
                title={t('backups.restoreConfirmBtn')}
                onClick={handleConfirmRestore}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-2 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
              >
                {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {t('backups.restoreConfirmBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
