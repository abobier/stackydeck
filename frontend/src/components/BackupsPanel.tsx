import React, { useEffect, useState } from 'react';
import {
  Archive,
  CalendarClock,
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
import {
  BulkActionBar,
  BulkConfirmModal,
  SelectAllCheckbox,
  bulkBtnClass,
} from './BulkActionBar';
import StickyActionFooter from './StickyActionFooter';
import LoadingSpinner from './LoadingSpinner';
import { getDateLocale, useI18n } from '../i18n';
import type {
  BackupRecord,
  BackupScheduleMode,
  BackupsOverviewResponse,
  BulkDeleteBackupsResponse,
} from '../types';

export default function BackupsPanel() {
  const { locale, t } = useI18n();
  const [data, setData] = useState<BackupsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Schedule form state
  const [schedEnabled, setSchedEnabled] = useState(false);
  const [schedMode, setSchedMode] = useState<BackupScheduleMode>('daily');
  const [schedHour, setSchedHour] = useState(3);
  const [schedMinute, setSchedMinute] = useState(0);
  const [schedWeekday, setSchedWeekday] = useState(0);
  const [schedCron, setSchedCron] = useState('0 3 * * *');
  const [schedRetention, setSchedRetention] = useState(7);
  const [schedBackupDir, setSchedBackupDir] = useState('');

  // Restore modal state
  const [restoreTarget, setRestoreTarget] = useState<BackupRecord | null>(null);
  const [restoreRedeploy, setRestoreRedeploy] = useState(true);
  const [selectedRecordIds, setSelectedRecordIds] = useState<Set<number>>(new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState<BackupRecord[] | null>(null);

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

  const handleRunFullBackup = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ ok: boolean; record: BackupRecord }>('/api/backups/full/run', {
        method: 'POST',
      });
      setFeedback({
        type: 'ok',
        text: t('backups.fullRunSuccess', { filename: res.record.filename }),
      });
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
        restored_stacks?: string[];
        redeployed: boolean;
        redeploy_warning?: string | null;
      }>(`/api/backups/${restoreTarget.id}/restore`, {
        method: 'POST',
        body: JSON.stringify({ redeploy: restoreRedeploy }),
      });
      const count = res.restored_stacks?.length ?? 0;
      if (res.redeploy_warning) {
        setFeedback({
          type: 'err',
          text: t('backups.fullRestoreWithWarning', { count, warning: res.redeploy_warning }),
        });
      } else {
        setFeedback({
          type: 'ok',
          text: res.redeployed
            ? t('backups.fullRestoreAndRedeployed', { count })
            : t('backups.fullRestoreSuccess', { count }),
        });
      }
      setRestoreTarget(null);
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

  const dateLocale = getDateLocale(locale);
  const fullRecords = data?.full_records ?? [];

  useEffect(() => {
    setSelectedRecordIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(fullRecords.map((r) => r.id));
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [data]);

  const selectedRecords = fullRecords.filter((r) => selectedRecordIds.has(r.id));
  const allFullSelected =
    fullRecords.length > 0 && selectedRecords.length === fullRecords.length;
  const someFullSelected =
    selectedRecords.length > 0 && selectedRecords.length < fullRecords.length;

  const toggleFullRecord = (id: number) => {
    setSelectedRecordIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllFullRecords = () => {
    if (allFullSelected) setSelectedRecordIds(new Set());
    else setSelectedRecordIds(new Set(fullRecords.map((r) => r.id)));
  };

  const handleConfirmBulkDelete = async () => {
    if (!confirmBulkDelete || confirmBulkDelete.length === 0) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<BulkDeleteBackupsResponse>('/api/backups/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids: confirmBulkDelete.map((r) => r.id) }),
      });
      setFeedback({
        type: 'ok',
        text: t('backups.bulkDeleted', { count: res.deleted_count }),
      });
      setSelectedRecordIds(new Set());
      setConfirmBulkDelete(null);
      await loadBackups();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };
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
      {/* Header strip */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
            <Archive className="h-4 w-4 text-sky-400" />
            {t('backups.fullTitle')}
          </h3>
          <p className="mt-0.5 text-[11px] text-slate-400">{t('backups.fullSubtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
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
          <button
            type="button"
            disabled={busy}
            title={t('backups.tooltip.fullRunNow')}
            onClick={handleRunFullBackup}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Archive className="h-3.5 w-3.5" />
            )}
            {t('backups.fullRunBtn')}
          </button>
        </div>
      </div>

      {/* KPI cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
          <div className="text-[11px] text-slate-400">{t('backups.kpi.count')}</div>
          <div className="mt-1 font-mono text-xl font-bold text-white">
            {fullRecords.filter((r) => r.status === 'ok').length}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
          <div className="text-[11px] text-slate-400">{t('backups.kpi.totalSize')}</div>
          <div className="mt-1 font-mono text-xl font-bold text-sky-300">
            {formatBytes(data?.full_total_size_bytes ?? 0, locale)}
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

      {/* Automatic schedule & retention form */}
      <form
        onSubmit={handleSaveSchedule}
        className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-emerald-400" />
            <span className="font-semibold text-white">{t('backups.scheduleTitle')}</span>
          </div>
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
            <label className="mb-1 block text-slate-400">{t('backups.fullRetentionLabel')}</label>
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
            placeholder={data?.effective_backup_dir || '/opt/stacks/.backups'}
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white sm:max-w-md"
          />
          <p className="mt-1 text-[11px] text-slate-400">{t('backups.directoryHelp')}</p>
        </div>

        <StickyActionFooter
          className="rounded-lg border-slate-800 bg-slate-950/90"
          left={
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  schedEnabled
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-slate-800 text-slate-400'
                }`}
              >
                {schedEnabled ? t('backups.enabled') : t('backups.disabled')}
              </span>
              {feedback && (
                <span
                  className={
                    feedback.type === 'ok' ? 'text-emerald-300' : 'text-rose-300'
                  }
                >
                  {feedback.text}
                </span>
              )}
            </div>
          }
        >
          <button
            type="submit"
            disabled={busy}
            title={t('backups.tooltip.saveSchedule')}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50 sm:w-auto"
          >
            <Save className="h-3.5 w-3.5" />
            {t('backups.saveScheduleBtn')}
          </button>
        </StickyActionFooter>
      </form>

      {/* Full backup history */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-2.5">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">
            {t('backups.fullHistoryTitle')} ({fullRecords.length})
          </h3>
          <BulkActionBar
            count={selectedRecords.length}
            busy={busy}
            onClear={() => setSelectedRecordIds(new Set())}
          >
            <button
              type="button"
              disabled={busy || selectedRecords.length === 0}
              title={t('bulk.tooltip.delete')}
              onClick={() => setConfirmBulkDelete(selectedRecords)}
              className={bulkBtnClass(selectedRecords.length > 0, 'rose')}
            >
              <Trash2 className="h-3 w-3" />
              {t('bulk.action.delete')}
            </button>
          </BulkActionBar>
        </div>

        {loading && !data ? (
          <LoadingSpinner />
        ) : fullRecords.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">{t('backups.fullEmpty')}</div>
        ) : (
          <>
            {/* Mobile cards */}
            <div className="divide-y divide-slate-800/70 lg:hidden">
              <div className="flex items-center gap-2 px-3.5 py-2 text-xs text-slate-300">
                <SelectAllCheckbox
                  checked={allFullSelected}
                  indeterminate={someFullSelected}
                  disabled={busy}
                  title={t('bulk.selectAll')}
                  ariaLabel={t('bulk.selectAll')}
                  onChange={toggleAllFullRecords}
                />
                <span>{t('bulk.selectAll')}</span>
              </div>
              {fullRecords.map((r) => {
                const isSelected = selectedRecordIds.has(r.id);
                return (
                <div
                  key={r.id}
                  className={`space-y-2 p-3.5 text-xs ${isSelected ? 'bg-sky-500/10' : ''}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        disabled={busy}
                        title={t('bulk.selectItem', { name: r.filename })}
                        aria-label={t('bulk.selectItem', { name: r.filename })}
                        onChange={() => toggleFullRecord(r.id)}
                        className="h-4 w-4 shrink-0 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                      />
                      <span className="truncate font-mono font-semibold text-white">
                        {r.filename}
                      </span>
                    </div>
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
                          title={t('backups.tooltip.fullRestore')}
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
                );
              })}
            </div>

            {/* Desktop table */}
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 uppercase text-slate-400">
                  <tr>
                    <th className="w-10 px-4 py-2.5">
                      <SelectAllCheckbox
                        checked={allFullSelected}
                        indeterminate={someFullSelected}
                        disabled={busy || fullRecords.length === 0}
                        title={t('bulk.selectAll')}
                        ariaLabel={t('bulk.selectAll')}
                        onChange={toggleAllFullRecords}
                      />
                    </th>
                    <th className="px-4 py-2.5">{t('backups.colArchive')}</th>
                    <th className="px-4 py-2.5">{t('backups.colDate')}</th>
                    <th className="px-4 py-2.5">{t('backups.colTrigger')}</th>
                    <th className="px-4 py-2.5">{t('backups.colSize')}</th>
                    <th className="px-4 py-2.5">{t('backups.colStatus')}</th>
                    <th className="px-4 py-2.5 text-right">{t('proxy.colActions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {fullRecords.map((r) => {
                    const isSelected = selectedRecordIds.has(r.id);
                    return (
                    <tr
                      key={r.id}
                      className={isSelected ? 'bg-sky-500/10 hover:bg-sky-500/15' : 'hover:bg-slate-800/40'}
                    >
                      <td className="w-10 px-4 py-2.5">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          disabled={busy}
                          title={t('bulk.selectItem', { name: r.filename })}
                          aria-label={t('bulk.selectItem', { name: r.filename })}
                          onChange={() => toggleFullRecord(r.id)}
                          className="h-4 w-4 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                        />
                      </td>
                      <td className="px-4 py-2.5 font-mono font-semibold text-white">
                        {r.filename}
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
                                title={t('backups.tooltip.fullRestore')}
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
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {confirmBulkDelete && (
        <BulkConfirmModal
          title={t('backups.bulkDeleteTitle', { count: confirmBulkDelete.length })}
          description={t('backups.bulkDeleteDesc', { count: confirmBulkDelete.length })}
          items={confirmBulkDelete.map((r) => r.filename)}
          confirmLabel={t('backups.bulkDeleteConfirm', { count: confirmBulkDelete.length })}
          confirmVariant="danger"
          busy={busy}
          onConfirm={handleConfirmBulkDelete}
          onClose={() => setConfirmBulkDelete(null)}
        />
      )}

      {/* Full restore confirmation modal */}
      {restoreTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <div className="flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                <RotateCcw className="h-4 w-4 text-amber-400" />
                {t('backups.fullRestoreModalTitle')}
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
                {t('backups.fullRestoreModalBody', {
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
                <span>{t('backups.fullRestoreRedeployLabel')}</span>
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
