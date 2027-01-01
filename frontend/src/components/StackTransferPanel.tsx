import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Download,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { AUTH_REQUIRED_EVENT, apiRequest, formatBytes } from '../api';
import {
  BulkActionBar,
  BulkConfirmModal,
  SelectAllCheckbox,
} from './BulkActionBar';
import LoadingSpinner from './LoadingSpinner';
import { getDateLocale, useI18n } from '../i18n';
import type {
  BackupRecord,
  BackupsOverviewResponse,
  BulkDeleteBackupsResponse,
  ExportBatchResponse,
  ImportInspectResponse,
  StackSummary,
} from '../types';

export default function StackTransferPanel({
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

  // Export state (multi-stack)
  const [selectedExportStacks, setSelectedExportStacks] = useState<Set<string>>(new Set());
  const [historyFilter, setHistoryFilter] = useState('__all__');
  const [selectedRecordIds, setSelectedRecordIds] = useState<Set<number>>(new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState<BackupRecord[] | null>(null);

  // Import state
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [inspectInfo, setInspectInfo] = useState<ImportInspectResponse | null>(null);
  const [importMode, setImportMode] = useState<'create' | 'rename' | 'replace'>('create');
  const [importTargetName, setImportTargetName] = useState('');
  const [importRedeploy, setImportRedeploy] = useState(false);

  // Restore export modal state
  const [restoreTarget, setRestoreTarget] = useState<BackupRecord | null>(null);
  const [restoreRedeploy, setRestoreRedeploy] = useState(true);

  const loadExports = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<BackupsOverviewResponse>('/api/backups', {
        cache: 'no-store',
      });
      setData(res);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadExports();
  }, []);

  useEffect(() => {
    setSelectedExportStacks((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(stacks.map((s) => s.name));
      let changed = false;
      const next = new Set<string>();
      for (const name of prev) {
        if (valid.has(name)) next.add(name);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [stacks]);

  useEffect(() => {
    setSelectedRecordIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set((data?.export_records ?? []).map((r) => r.id));
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [data]);

  const handleExport = async () => {
    const chosen = stacks
      .filter((s) => selectedExportStacks.has(s.name))
      .map((s) => s.name);
    if (chosen.length === 0) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<ExportBatchResponse>('/api/backups/export-batch', {
        method: 'POST',
        body: JSON.stringify({ stacks: chosen }),
      });
      if (res.errors.length > 0) {
        setFeedback({
          type: 'err',
          text: t('transfer.exportBatchPartial', {
            okCount: res.records.length,
            errors: res.errors.join('\n'),
          }),
        });
      } else {
        setFeedback({
          type: 'ok',
          text:
            res.records.length === 1
              ? t('transfer.exportSuccess', {
                  stack: res.records[0].stack_name,
                  filename: res.records[0].filename,
                })
              : t('transfer.exportBatchSuccess', { count: res.records.length }),
        });
        setSelectedExportStacks(new Set());
      }
      await loadExports();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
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
      await loadExports();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleInspectUpload = async () => {
    if (!selectedFile) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/backups/import/inspect', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: selectedFile,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401) {
          window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT));
        }
        throw new Error(json.error || `HTTP error ${res.status}`);
      }
      const info = json as ImportInspectResponse;
      setInspectInfo(info);
      if (info.exists) {
        setImportMode('rename');
        setImportTargetName(`${info.detected_stack}-copy`);
      } else {
        setImportMode('create');
        setImportTargetName(info.detected_stack);
      }
      setImportRedeploy(false);
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelImport = async () => {
    if (inspectInfo?.token) {
      apiRequest(`/api/backups/import/stage/${inspectInfo.token}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    setInspectInfo(null);
  };

  const handleCommitImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inspectInfo) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        stack_name: string;
        redeployed: boolean;
        redeploy_warning?: string | null;
      }>('/api/backups/import/commit', {
        method: 'POST',
        body: JSON.stringify({
          token: inspectInfo.token,
          mode: importMode,
          target_name: importMode === 'replace' ? inspectInfo.detected_stack : importTargetName.trim(),
          redeploy: importRedeploy,
        }),
      });
      if (res.redeploy_warning) {
        setFeedback({
          type: 'err',
          text: t('transfer.importWithWarning', {
            stack: res.stack_name,
            warning: res.redeploy_warning,
          }),
        });
      } else {
        setFeedback({
          type: 'ok',
          text: res.redeployed
            ? t('transfer.importAndDeployed', { stack: res.stack_name })
            : t('transfer.importSuccess', { stack: res.stack_name }),
        });
      }
      setInspectInfo(null);
      onStacksChanged?.();
      await loadExports();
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
      await loadExports();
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
      await loadExports();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const dateLocale = getDateLocale(locale);
  const exportsList = data?.export_records ?? [];
  const filteredExports =
    historyFilter === '__all__'
      ? exportsList
      : exportsList.filter((r) => r.stack_name === historyFilter);
  const stackNames = Array.from(
    new Set([...stacks.map((s) => s.name), ...exportsList.map((r) => r.stack_name)])
  ).sort();

  const allExportStacksSelected =
    stacks.length > 0 && selectedExportStacks.size === stacks.length;
  const someExportStacksSelected =
    selectedExportStacks.size > 0 && selectedExportStacks.size < stacks.length;

  const toggleExportStack = (name: string) => {
    setSelectedExportStacks((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const toggleAllExportStacks = () => {
    if (allExportStacksSelected) {
      setSelectedExportStacks(new Set());
    } else {
      setSelectedExportStacks(new Set(stacks.map((s) => s.name)));
    }
  };

  const selectedRecords = exportsList.filter((r) => selectedRecordIds.has(r.id));
  const visibleSelectedRecords = filteredExports.filter((r) => selectedRecordIds.has(r.id)).length;
  const allVisibleRecordsSelected =
    filteredExports.length > 0 && visibleSelectedRecords === filteredExports.length;
  const someVisibleRecordsSelected =
    visibleSelectedRecords > 0 && visibleSelectedRecords < filteredExports.length;

  const toggleRecord = (id: number) => {
    setSelectedRecordIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllVisibleRecords = () => {
    setSelectedRecordIds((prev) => {
      const next = new Set(prev);
      if (allVisibleRecordsSelected) {
        for (const r of filteredExports) next.delete(r.id);
      } else {
        for (const r of filteredExports) next.add(r.id);
      }
      return next;
    });
  };

  const formatTimestamp = (ts: number) =>
    new Date(ts * 1000).toLocaleString(dateLocale, {
      dateStyle: 'short',
      timeStyle: 'short',
    });

  return (
    <div className="space-y-4">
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

      {/* Export & Import cards side-by-side */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Export card */}
        <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Archive className="h-4 w-4 text-emerald-400" />
              {t('transfer.exportTitle')}
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-400">{t('transfer.exportSubtitle')}</p>
          </div>
          <div className="space-y-2.5">
            {stacks.length === 0 ? (
              <div className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-4 text-center text-xs text-slate-500">
                {t('transfer.noStacks')}
              </div>
            ) : (
              <div className="rounded-lg border border-slate-800 bg-slate-950/70">
                <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2 text-[11px] text-slate-400">
                  <label className="inline-flex cursor-pointer items-center gap-2">
                    <SelectAllCheckbox
                      checked={allExportStacksSelected}
                      indeterminate={someExportStacksSelected}
                      disabled={busy}
                      title={t('transfer.exportSelectAll')}
                      ariaLabel={t('transfer.exportSelectAll')}
                      onChange={toggleAllExportStacks}
                    />
                    <span>{t('transfer.exportSelectAll')}</span>
                  </label>
                  <span className="font-mono text-[10px]">
                    {selectedExportStacks.size} / {stacks.length}
                  </span>
                </div>
                <div className="max-h-44 divide-y divide-slate-800/60 overflow-y-auto">
                  {stacks.map((s) => {
                    const checked = selectedExportStacks.has(s.name);
                    return (
                      <label
                        key={s.name}
                        className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-xs ${
                          checked ? 'bg-emerald-500/10 text-emerald-200' : 'text-slate-200 hover:bg-slate-800/50'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            title={t('bulk.selectItem', { name: s.name })}
                            aria-label={t('bulk.selectItem', { name: s.name })}
                            onChange={() => toggleExportStack(s.name)}
                            className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-slate-600 bg-slate-900 text-emerald-500 focus:ring-emerald-500"
                          />
                          <span className="truncate font-mono">{s.name}</span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] text-slate-400">
                          {s.running_containers}/{s.total_containers}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="flex justify-end">
              <button
                type="button"
                disabled={busy || selectedExportStacks.size === 0}
                title={t('transfer.tooltip.exportBtn')}
                onClick={handleExport}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                {selectedExportStacks.size > 1
                  ? t('transfer.exportSelectedBtn', { count: selectedExportStacks.size })
                  : t('transfer.exportBtn')}
              </button>
            </div>
          </div>
        </div>

        {/* Import card */}
        <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Upload className="h-4 w-4 text-sky-400" />
              {t('transfer.importTitle')}
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-400">{t('transfer.importSubtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".tar.gz,.tgz,application/gzip"
              onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              disabled={busy}
              className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200 file:mr-2 file:rounded file:border-0 file:bg-slate-800 file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-sky-300 hover:file:bg-slate-700"
            />
            <button
              type="button"
              disabled={busy || !selectedFile}
              title={t('transfer.tooltip.uploadInspect')}
              onClick={handleInspectUpload}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              {t('transfer.uploadInspectBtn')}
            </button>
          </div>
        </div>
      </div>

      {/* Saved exports history */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">
            {t('transfer.exportsHistoryTitle')} ({filteredExports.length})
          </h3>
          <div className="flex items-center gap-2">
            {stackNames.length > 0 && (
              <select
                value={historyFilter}
                onChange={(e) => setHistoryFilter(e.target.value)}
                className="rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-200"
              >
                <option value="__all__">{t('backups.filterAll')}</option>
                {stackNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              disabled={loading || busy}
              title={t('backups.tooltip.refresh')}
              onClick={loadExports}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {selectedRecords.length > 0 && (
          <div className="border-b border-slate-800 p-3">
            <BulkActionBar
              count={selectedRecords.length}
              busy={busy}
              onClear={() => setSelectedRecordIds(new Set())}
            >
              <button
                type="button"
                disabled={busy}
                title={t('bulk.tooltip.delete')}
                onClick={() => setConfirmBulkDelete(selectedRecords)}
                className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {t('bulk.action.delete')}
              </button>
            </BulkActionBar>
          </div>
        )}

        {loading && !data ? (
          <LoadingSpinner />
        ) : filteredExports.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">{t('transfer.emptyExports')}</div>
        ) : (
          <>
            <div className="divide-y divide-slate-800/70 lg:hidden">
              <div className="flex items-center gap-2 px-3.5 py-2 text-xs text-slate-300">
                <SelectAllCheckbox
                  checked={allVisibleRecordsSelected}
                  indeterminate={someVisibleRecordsSelected}
                  disabled={busy}
                  title={t('bulk.selectAll')}
                  ariaLabel={t('bulk.selectAll')}
                  onChange={toggleAllVisibleRecords}
                />
                <span>{t('bulk.selectAll')}</span>
              </div>
              {filteredExports.map((r) => {
                const isSelected = selectedRecordIds.has(r.id);
                return (
                <div
                  key={r.id}
                  className={`space-y-2 p-3.5 text-xs ${isSelected ? 'bg-sky-500/10' : ''}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        disabled={busy}
                        title={t('bulk.selectItem', { name: r.filename })}
                        aria-label={t('bulk.selectItem', { name: r.filename })}
                        onChange={() => toggleRecord(r.id)}
                        className="h-4 w-4 shrink-0 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                      />
                      <span className="truncate font-mono font-semibold text-white">{r.stack_name}</span>
                    </div>
                    <span className="font-mono text-sky-300">
                      {r.status === 'ok' ? formatBytes(r.size_bytes, locale) : '—'}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-3 text-[11px] text-slate-400">
                    <span>{formatTimestamp(r.created_at)}</span>
                    <span className="truncate font-mono">{r.filename}</span>
                  </div>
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
                );
              })}
            </div>

            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 uppercase text-slate-400">
                  <tr>
                    <th className="w-10 px-4 py-2.5">
                      <SelectAllCheckbox
                        checked={allVisibleRecordsSelected}
                        indeterminate={someVisibleRecordsSelected}
                        disabled={busy || filteredExports.length === 0}
                        title={t('bulk.selectAll')}
                        ariaLabel={t('bulk.selectAll')}
                        onChange={toggleAllVisibleRecords}
                      />
                    </th>
                    <th className="px-4 py-2.5">{t('backups.colStack')}</th>
                    <th className="px-4 py-2.5">{t('backups.colDate')}</th>
                    <th className="px-4 py-2.5">{t('backups.colSize')}</th>
                    <th className="px-4 py-2.5">{t('backups.colStatus')}</th>
                    <th className="px-4 py-2.5 text-right">{t('proxy.colActions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredExports.map((r) => {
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
                          onChange={() => toggleRecord(r.id)}
                          className="h-4 w-4 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                        />
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="font-mono font-semibold text-white">{r.stack_name}</div>
                        <div className="truncate font-mono text-[10px] text-slate-500">
                          {r.filename}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-slate-300">
                        {formatTimestamp(r.created_at)}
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
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Import confirmation & conflict resolution modal */}
      {inspectInfo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <form
            onSubmit={handleCommitImport}
            className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                <Upload className="h-4 w-4 text-sky-400" />
                {t('transfer.importModalTitle')}
              </h3>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={handleCancelImport}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs sm:p-5">
              <div className="grid grid-cols-3 gap-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                <div>
                  <div className="text-[10px] uppercase text-slate-400">
                    {t('transfer.detectedStack')}
                  </div>
                  <div className="mt-0.5 truncate font-mono font-semibold text-sky-300">
                    {inspectInfo.detected_stack}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase text-slate-400">
                    {t('transfer.fileCount')}
                  </div>
                  <div className="mt-0.5 font-mono font-semibold text-white">
                    {inspectInfo.file_count}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase text-slate-400">
                    {t('backups.colSize')}
                  </div>
                  <div className="mt-0.5 font-mono font-semibold text-white">
                    {formatBytes(inspectInfo.size_bytes, locale)}
                  </div>
                </div>
              </div>

              {!inspectInfo.has_compose_file && (
                <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>{t('transfer.noComposeWarning')}</span>
                </div>
              )}

              {inspectInfo.exists ? (
                <div className="space-y-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
                  <div className="flex items-start gap-2 text-amber-200">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                    <span>
                      {t('transfer.conflictMessage', { stack: inspectInfo.detected_stack })}
                    </span>
                  </div>

                  <label className="flex items-start gap-2 text-slate-100">
                    <input
                      type="radio"
                      name="importMode"
                      checked={importMode === 'rename'}
                      onChange={() => setImportMode('rename')}
                      className="mt-0.5"
                    />
                    <div className="flex-1 space-y-1.5">
                      <div className="font-medium">{t('transfer.modeRename')}</div>
                      {importMode === 'rename' && (
                        <input
                          required
                          value={importTargetName}
                          onChange={(e) => setImportTargetName(e.target.value)}
                          placeholder={`${inspectInfo.detected_stack}-copy`}
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                        />
                      )}
                    </div>
                  </label>

                  <label className="flex items-start gap-2 text-rose-200">
                    <input
                      type="radio"
                      name="importMode"
                      checked={importMode === 'replace'}
                      onChange={() => setImportMode('replace')}
                      className="mt-0.5"
                    />
                    <div>
                      <div className="font-medium">{t('transfer.modeReplace')}</div>
                      <p className="mt-0.5 text-[11px] text-rose-200/80">
                        {t('transfer.modeReplaceWarn', { stack: inspectInfo.detected_stack })}
                      </p>
                    </div>
                  </label>
                </div>
              ) : (
                <div>
                  <label className="mb-1 block text-slate-300">
                    {t('transfer.targetNameLabel')}
                  </label>
                  <input
                    required
                    value={importTargetName}
                    onChange={(e) => setImportTargetName(e.target.value)}
                    placeholder={inspectInfo.detected_stack}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
              )}

              <label className="flex items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={importRedeploy}
                  onChange={(e) => setImportRedeploy(e.target.checked)}
                />
                <span>{t('transfer.importRedeployLabel')}</span>
              </label>
            </div>

            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                disabled={busy}
                title={t('common.cancel')}
                onClick={handleCancelImport}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                title={t('transfer.confirmImportBtn')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-medium text-white disabled:opacity-50 ${
                  importMode === 'replace'
                    ? 'bg-rose-600 hover:bg-rose-500'
                    : 'bg-sky-600 hover:bg-sky-500'
                }`}
              >
                {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {importMode === 'replace'
                  ? t('transfer.confirmReplaceBtn')
                  : t('transfer.confirmImportBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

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

      {/* Restore export confirmation modal */}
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
