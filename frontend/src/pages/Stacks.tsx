import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Pause,
  Square,
  RotateCw,
  RefreshCw,
  Download,
  Save,
  Trash2,
  Plus,
  Layers,
  Sparkles,
  Terminal,
  FileCode2,
  KeyRound,
  ChevronDown,
  X,
  AlertTriangle,
  ArrowLeftRight,
  Archive,
  Eraser,
} from 'lucide-react';
import { apiRequest, streamNdjsonRequest } from '../api';
import DockerPruneModal, {
  DEFAULT_PRUNE_OPTIONS,
  buildPruneCommandPreview,
  type PruneOptionsState,
  type PruneResponse,
} from '../components/DockerPruneModal';
import StackTransferPanel from '../components/StackTransferPanel';
import ExecutionOutputModal, {
  type ExecutionOutputState,
} from '../components/ExecutionOutputModal';
import {
  BulkActionBar,
  BulkConfirmModal,
  SelectAllCheckbox,
  bulkBtnClass,
} from '../components/BulkActionBar';
import LoadingSpinner from '../components/LoadingSpinner';
import StickyPageHeader from '../components/StickyPageHeader';
import {
  DEFAULT_DOWN_OPTIONS,
  DEFAULT_STACK_LOGS_REFRESH_SECS,
  DEFAULT_UP_OPTIONS,
  STACK_LOGS_REFRESH_PRESETS,
  buildComposeCommandPreview,
  normalizeLogsRefreshSecs,
  resolveSelectedStackName,
  type StackAction,
  type StackActionOptions,
  type StackDownOptions,
  type StackRmiMode,
  type StackUpOptions,
} from '../composeActions';
import { useI18n } from '../i18n';
import type {
  AppSettings,
  ExportBatchResponse,
  StackDetail,
  StackSummary,
} from '../types';
import NewStackModal, {
  type EditStackInitial,
  type NewStackMode,
  type ParsedWizardCompose,
} from '../components/NewStackModal';

interface ExecModalState {
  stackName: string;
  action: StackAction;
  command: string;
  status: 'running' | 'ok' | 'err';
  output: string;
}

type StackStreamEvent =
  | { type: 'meta'; command: string }
  | { type: 'log'; line: string }
  | {
      type: 'done';
      ok: boolean;
      command?: string;
      error?: string | null;
      succeeded?: string[];
      errors?: string[];
    };

const MAX_STREAM_OUTPUT_CHARS = 120_000;

function appendStreamLine(prev: string, line: string): string {
  const next = prev ? `${prev}\n${line}` : line;
  return next.length > MAX_STREAM_OUTPUT_CHARS
    ? next.slice(-MAX_STREAM_OUTPUT_CHARS)
    : next;
}

export default function Stacks({ baseDomain }: { baseDomain?: string }) {
  const { t } = useI18n();
  const [pageTab, setPageTab] = useState<'stacks' | 'transfer'>('stacks');
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [detail, setDetail] = useState<StackDetail | null>(null);
  const [composeYaml, setComposeYaml] = useState('');
  const [envContent, setEnvContent] = useState('');
  const [activeTab, setActiveTab] = useState<'compose' | 'env' | 'logs'>('compose');
  const [logs, setLogs] = useState('');
  const [logsRefreshSecs, setLogsRefreshSecs] = useState(DEFAULT_STACK_LOGS_REFRESH_SECS);
  const [logsPaused, setLogsPaused] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logsUpdatedAt, setLogsUpdatedAt] = useState<number | null>(null);
  const [loadingStacks, setLoadingStacks] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [optionsModal, setOptionsModal] = useState<'up' | 'down' | null>(null);
  const [execModal, setExecModal] = useState<ExecModalState | null>(null);
  const [bulkExecModal, setBulkExecModal] = useState<ExecutionOutputState | null>(null);
  const [selectedStackNames, setSelectedStackNames] = useState<Set<string>>(new Set());
  const [bulkConfirm, setBulkConfirm] = useState<{
    action: 'update' | 'delete';
    names: string[];
  } | null>(null);
  const [pruneTarget, setPruneTarget] = useState<
    { mode: 'all' } | { mode: 'stacks'; names: string[] } | null
  >(null);
  const [pruneOpts, setPruneOpts] = useState<PruneOptionsState>(DEFAULT_PRUNE_OPTIONS);

  useEffect(() => {
    setSelectedStackNames((prev) => {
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

  const [newModalMode, setNewModalMode] = useState<NewStackMode | null>(null);
  const [editWizardData, setEditWizardData] = useState<EditStackInitial | null>(null);
  const [parsingWizard, setParsingWizard] = useState(false);

  const logsEndRef = useRef<HTMLDivElement>(null);
  const logsContainerRef = useRef<HTMLDivElement>(null);
  const logsFetchingRef = useRef(false);

  const loadStacks = async () => {
    setLoadingStacks(true);
    try {
      const list = await apiRequest<StackSummary[]>('/api/stacks');
      setStacks(list);
      setDetail((prev) => {
        if (!prev) return prev;
        const match = list.find((item) => item.name === prev.name);
        if (!match) return prev;
        if (
          match.status === prev.status &&
          match.running_containers === prev.running_containers &&
          match.total_containers === prev.total_containers
        ) {
          return prev;
        }
        return {
          ...prev,
          status: match.status,
          running_containers: match.running_containers,
          total_containers: match.total_containers,
        };
      });
      setSelectedName((prev) => resolveSelectedStackName(prev, list));
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setLoadingStacks(false);
    }
  };

  const loadDetail = async (name: string) => {
    setLoadingDetail(true);
    try {
      const d = await apiRequest<StackDetail>(`/api/stacks/${encodeURIComponent(name)}`);
      setDetail(d);
      setComposeYaml(d.compose_yaml);
      setEnvContent(d.env_content);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setLoadingDetail(false);
    }
  };

  useEffect(() => {
    loadStacks();
    apiRequest<AppSettings>('/api/settings')
      .then((s) => {
        setLogsRefreshSecs(normalizeLogsRefreshSecs(s.stack_logs_refresh_secs));
      })
      .catch(() => {
        // Keep default 10s interval when settings cannot be loaded
      });
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        loadStacks();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  useEffect(() => {
    if (selectedName) {
      setLogs('');
      setLogsError(null);
      setLogsUpdatedAt(null);
      loadDetail(selectedName);
    } else {
      setDetail(null);
    }
  }, [selectedName]);

  const fetchStackLogs = async (name: string) => {
    if (logsFetchingRef.current) return;
    logsFetchingRef.current = true;
    setLogsLoading(true);
    const el = logsContainerRef.current;
    const wasNearBottom =
      !el || el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    try {
      const res = await apiRequest<{ ok: boolean; logs: string; updated_at: number }>(
        `/api/stacks/${encodeURIComponent(name)}/logs?tail=200`
      );
      setLogs((res.logs || '').slice(-60000));
      setLogsUpdatedAt(res.updated_at || Math.floor(Date.now() / 1000));
      setLogsError(null);
      if (wasNearBottom) {
        window.requestAnimationFrame(() => {
          logsEndRef.current?.scrollIntoView({ behavior: 'auto' });
        });
      }
    } catch (e: any) {
      setLogsError(e?.message || String(e));
    } finally {
      logsFetchingRef.current = false;
      setLogsLoading(false);
    }
  };

  useEffect(() => {
    if (activeTab !== 'logs' || !selectedName) return;
    fetchStackLogs(selectedName);
    if (logsPaused || logsRefreshSecs <= 0) return;

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchStackLogs(selectedName);
      }
    }, logsRefreshSecs * 1000);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchStackLogs(selectedName);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [activeTab, selectedName, logsPaused, logsRefreshSecs]);

  const handleLogsIntervalChange = (nextRaw: number) => {
    const next = normalizeLogsRefreshSecs(nextRaw);
    setLogsRefreshSecs(next);
    if (next > 0) {
      setLogsPaused(false);
    }
    apiRequest('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ stack_logs_refresh_secs: next }),
    }).catch(() => {
      // ignore background persistence failure
    });
  };

  const handleOpenEditWizard = async () => {
    if (!detail) return;
    setParsingWizard(true);
    setFeedback(null);
    try {
      const parsed = await apiRequest<ParsedWizardCompose>('/api/stacks/parse-wizard', {
        method: 'POST',
        body: JSON.stringify({ compose_yaml: composeYaml }),
      });
      setEditWizardData({
        name: detail.name,
        composeYaml,
        envContent,
        parsed,
      });
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setParsingWizard(false);
    }
  };

  const handleSave = async () => {
    if (!selectedName) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/stacks/${encodeURIComponent(selectedName)}`, {
        method: 'PUT',
        body: JSON.stringify({ compose_yaml: composeYaml, env_content: envContent }),
      });
      setFeedback({ type: 'ok', text: t('stacks.saved') });
      await loadDetail(selectedName);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleAction = async (action: StackAction, options?: StackActionOptions) => {
    if (!selectedName) return;
    const targetName = selectedName;
    const effectiveOptions =
      options ??
      (action === 'up'
        ? DEFAULT_UP_OPTIONS
        : action === 'down'
          ? DEFAULT_DOWN_OPTIONS
          : undefined);
    const commandPreview = buildComposeCommandPreview(action, effectiveOptions);

    setOptionsModal(null);
    setBusy(true);
    setFeedback(null);
    setExecModal({
      stackName: targetName,
      action,
      command: commandPreview,
      status: 'running',
      output: '',
    });

    let finalOk = false;
    let finalCommand = commandPreview;
    let sawDone = false;

    try {
      if (action === 'up' || action === 'update') {
        await apiRequest(`/api/stacks/${encodeURIComponent(targetName)}`, {
          method: 'PUT',
          body: JSON.stringify({ compose_yaml: composeYaml, env_content: envContent }),
        });
      }
      await streamNdjsonRequest<StackStreamEvent>(
        `/api/stacks/${encodeURIComponent(targetName)}/action/stream`,
        {
          method: 'POST',
          body: JSON.stringify({ action, options: effectiveOptions }),
        },
        (ev) => {
          if (ev.type === 'meta' && ev.command) {
            finalCommand = ev.command;
            setExecModal((prev) => (prev ? { ...prev, command: ev.command } : prev));
          } else if (ev.type === 'log') {
            setExecModal((prev) =>
              prev ? { ...prev, output: appendStreamLine(prev.output, ev.line) } : prev
            );
          } else if (ev.type === 'done') {
            sawDone = true;
            finalOk = ev.ok;
            if (ev.command) finalCommand = ev.command;
            setExecModal((prev) =>
              prev
                ? {
                    ...prev,
                    command: finalCommand,
                    status: ev.ok ? 'ok' : 'err',
                    output:
                      !ev.ok && ev.error && !prev.output.includes(ev.error)
                        ? appendStreamLine(prev.output, `ERROR: ${ev.error}`)
                        : prev.output,
                  }
                : prev
            );
          }
        }
      );
      if (!sawDone) {
        setExecModal((prev) =>
          prev ? { ...prev, command: finalCommand, status: 'ok' } : prev
        );
      }
      await loadStacks();
      if (action === 'up' || action === 'update') {
        await loadDetail(targetName);
      }
    } catch (e: any) {
      const msg = e?.message || String(e);
      setExecModal((prev) =>
        prev
          ? {
              ...prev,
              command: finalCommand,
              status: 'err',
              output: prev.output ? appendStreamLine(prev.output, `ERROR: ${msg}`) : msg,
            }
          : {
              stackName: targetName,
              action,
              command: finalCommand,
              status: 'err',
              output: msg,
            }
      );
    } finally {
      if (sawDone && !finalOk) {
        await loadStacks().catch(() => {});
      }
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedName) return;
    if (!window.confirm(t('stacks.confirmDelete', { name: selectedName }))) return;
    setBusy(true);
    try {
      await apiRequest(`/api/stacks/${encodeURIComponent(selectedName)}`, { method: 'DELETE' });
      const removedName = selectedName;
      setSelectedName(null);
      setDetail(null);
      setFeedback({ type: 'ok', text: t('stacks.deleted', { name: removedName }) });
      await loadStacks();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleQuickExport = async () => {
    if (!selectedName) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/backups/export', {
        method: 'POST',
        body: JSON.stringify({ stack: selectedName }),
      });
      setFeedback({ type: 'ok', text: t('stacks.exportCreated', { name: selectedName }) });
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const selectedNamesList = stacks
    .filter((s) => selectedStackNames.has(s.name))
    .map((s) => s.name);
  const allStacksSelected = stacks.length > 0 && selectedNamesList.length === stacks.length;
  const someStacksSelected =
    selectedNamesList.length > 0 && selectedNamesList.length < stacks.length;

  const toggleSelectStack = (name: string) => {
    setSelectedStackNames((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const toggleSelectAllStacks = () => {
    if (allStacksSelected) {
      setSelectedStackNames(new Set());
    } else {
      setSelectedStackNames(new Set(stacks.map((s) => s.name)));
    }
  };

  const handleBulkStackAction = async (
    action: 'up' | 'down' | 'restart' | 'update' | 'delete',
    names: string[]
  ) => {
    if (names.length === 0) return;
    const title =
      action === 'delete'
        ? t('stacks.bulk.modal.deleteTitle', { count: names.length })
        : action === 'update'
          ? t('stacks.bulk.modal.updateTitle', { count: names.length })
          : `${t(`stacks.action.${action}`)} (${names.length})`;
    const commandPreview =
      action === 'delete'
        ? `docker compose down --remove-orphans && rm -rf <${names.length} stack(s)>`
        : `docker compose ${action} <${names.length} stack(s)>`;

    setBulkConfirm(null);
    setBusy(true);
    setBulkExecModal({
      title,
      command: commandPreview,
      status: 'running',
      output: '',
      runningHint: t('stacks.bulk.runningHint'),
    });
    let finalCommand = commandPreview;
    let sawDone = false;

    try {
      await streamNdjsonRequest<StackStreamEvent>(
        '/api/stacks/bulk/stream',
        {
          method: 'POST',
          body: JSON.stringify({ names, action }),
        },
        (ev) => {
          if (ev.type === 'meta' && ev.command) {
            finalCommand = ev.command;
            setBulkExecModal((prev) => (prev ? { ...prev, command: ev.command } : prev));
          } else if (ev.type === 'log') {
            setBulkExecModal((prev) =>
              prev ? { ...prev, output: appendStreamLine(prev.output, ev.line) } : prev
            );
          } else if (ev.type === 'done') {
            sawDone = true;
            if (ev.command) finalCommand = ev.command;
            setBulkExecModal((prev) =>
              prev
                ? {
                    ...prev,
                    command: finalCommand,
                    status: ev.ok ? 'ok' : 'err',
                  }
                : prev
            );
          }
        }
      );
      if (!sawDone) {
        setBulkExecModal((prev) =>
          prev ? { ...prev, command: finalCommand, status: 'ok' } : prev
        );
      }
      if (action === 'delete') {
        setSelectedStackNames(new Set());
        if (selectedName && names.includes(selectedName)) {
          setSelectedName(null);
          setDetail(null);
        }
      }
      await loadStacks();
    } catch (e: any) {
      const msg = e?.message || String(e);
      setBulkExecModal((prev) =>
        prev
          ? {
              ...prev,
              command: finalCommand,
              status: 'err',
              output: prev.output ? appendStreamLine(prev.output, `ERROR: ${msg}`) : msg,
            }
          : {
              title,
              command: finalCommand,
              status: 'err',
              output: msg,
            }
      );
    } finally {
      setBusy(false);
    }
  };

  const handleBulkExportStacks = async (names: string[]) => {
    if (names.length === 0) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<ExportBatchResponse>('/api/backups/export-batch', {
        method: 'POST',
        body: JSON.stringify({ stacks: names }),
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
          text: t('transfer.exportBatchSuccess', { count: res.records.length }),
        });
      }
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleRunPrune = async () => {
    if (!pruneTarget) return;
    const targetNames = pruneTarget.mode === 'stacks' ? pruneTarget.names : undefined;
    const commandPreview = buildPruneCommandPreview(pruneOpts, targetNames);
    if (!commandPreview) return;

    const target = pruneTarget;
    setPruneTarget(null);
    setBusy(true);

    const modalTitle =
      target.mode === 'all'
        ? t('containers.pruneModal.title')
        : target.names.length === 1
          ? t('stacks.pruneModal.singleTitle', { name: target.names[0] })
          : t('stacks.pruneModal.multiTitle', { count: target.names.length });

    setBulkExecModal({
      title: modalTitle,
      command: commandPreview,
      status: 'running',
      output: '',
      runningHint:
        target.mode === 'all'
          ? t('containers.pruneModal.runningHint')
          : t('stacks.pruneModal.runningHint'),
    });

    try {
      if (target.mode === 'all') {
        const res = await apiRequest<PruneResponse>('/api/containers/prune', {
          method: 'POST',
          body: JSON.stringify(pruneOpts),
        });
        setBulkExecModal({
          title: modalTitle,
          command: res.command || commandPreview,
          status: res.ok ? 'ok' : 'err',
          output: res.output || '',
        });
      } else if (target.names.length === 1) {
        const name = target.names[0];
        const res = await apiRequest<PruneResponse>(
          `/api/stacks/${encodeURIComponent(name)}/prune`,
          {
            method: 'POST',
            body: JSON.stringify(pruneOpts),
          }
        );
        setBulkExecModal({
          title: modalTitle,
          command: res.command || commandPreview,
          status: res.ok ? 'ok' : 'err',
          output: res.output || '',
        });
      } else {
        let allOk = true;
        let combinedOutput = '';
        for (const name of target.names) {
          combinedOutput = combinedOutput
            ? `${combinedOutput}\n\n=== ${name} ===`
            : `=== ${name} ===`;
          setBulkExecModal((prev) =>
            prev ? { ...prev, output: combinedOutput } : prev
          );
          try {
            const res = await apiRequest<PruneResponse>(
              `/api/stacks/${encodeURIComponent(name)}/prune`,
              {
                method: 'POST',
                body: JSON.stringify(pruneOpts),
              }
            );
            if (!res.ok) allOk = false;
            if (res.output) {
              combinedOutput = `${combinedOutput}\n${res.output}`;
            }
          } catch (err: any) {
            allOk = false;
            combinedOutput = `${combinedOutput}\nERROR: ${err?.message || String(err)}`;
          }
          setBulkExecModal((prev) =>
            prev ? { ...prev, output: combinedOutput } : prev
          );
        }
        setBulkExecModal({
          title: modalTitle,
          command: commandPreview,
          status: allOk ? 'ok' : 'err',
          output: combinedOutput,
        });
      }
    } catch (e: any) {
      setBulkExecModal({
        title: modalTitle,
        command: commandPreview,
        status: 'err',
        output: e?.message || String(e),
      });
    } finally {
      setBusy(false);
      await loadStacks();
      if (selectedName) {
        await loadDetail(selectedName);
      }
    }
  };

  return (
    <div className="space-y-4">
      <StickyPageHeader className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
            <Layers className="h-5 w-5 text-sky-400" />
            {t('stacks.title')}
          </h2>
          <p className="text-xs text-slate-400">{t('stacks.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            title={t('stacks.tooltip.refresh')}
            onClick={() => {
              loadStacks();
              if (selectedName) loadDetail(selectedName);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loadingStacks || loadingDetail ? 'animate-spin' : ''}`}
            />
            {t('common.refresh')}
          </button>
          <button
            type="button"
            disabled={busy || stacks.length === 0}
            title={t('stacks.tooltip.updateAll')}
            onClick={() =>
              setBulkConfirm({ action: 'update', names: stacks.map((s) => s.name) })
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" />
            {t('stacks.updateAll')}
          </button>
          <button
            type="button"
            disabled={busy}
            title={t('stacks.tooltip.pruneAll')}
            onClick={() => setPruneTarget({ mode: 'all' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
          >
            <Eraser className="h-3.5 w-3.5" />
            {t('stacks.pruneAll')}
          </button>
          <button
            type="button"
            title={t('stacks.tooltip.newStack')}
            onClick={() => setNewModalMode('wizard')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500"
          >
            <Plus className="h-3.5 w-3.5" />
            {t('stacks.newStack')}
          </button>
        </div>
      </div>

      {/* Page Tabs: Stacks / Import-Export */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800">
        <div role="tablist" className="flex gap-1 overflow-x-auto">
          <button
            type="button"
            role="tab"
            aria-selected={pageTab === 'stacks'}
            title={t('stacks.tabs.tooltip.stacks')}
            onClick={() => setPageTab('stacks')}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
              pageTab === 'stacks'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            {t('stacks.tabs.stacks')}
            <span className="rounded-full bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
              {stacks.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={pageTab === 'transfer'}
            title={t('stacks.tabs.tooltip.transfer')}
            onClick={() => setPageTab('transfer')}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
              pageTab === 'transfer'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
            {t('stacks.tabs.transfer')}
          </button>
        </div>
        {pageTab === 'stacks' && (
          <div className="pb-1.5">
            <BulkActionBar
              count={selectedNamesList.length}
              busy={busy}
              onClear={() => setSelectedStackNames(new Set())}
            >
              <button
                type="button"
                disabled={busy || selectedNamesList.length === 0}
                title={t('stacks.bulk.tooltip.up')}
                onClick={() => handleBulkStackAction('up', selectedNamesList)}
                className={bulkBtnClass(selectedNamesList.length > 0, 'emerald')}
              >
                <Play className="h-3 w-3" />
                {t('stacks.action.up')}
              </button>
              <button
                type="button"
                disabled={busy || selectedNamesList.length === 0}
                title={t('stacks.bulk.tooltip.down')}
                onClick={() => handleBulkStackAction('down', selectedNamesList)}
                className={bulkBtnClass(selectedNamesList.length > 0, 'amber')}
              >
                <Square className="h-3 w-3" />
                {t('stacks.action.down')}
              </button>
              <button
                type="button"
                disabled={busy || selectedNamesList.length === 0}
                title={t('stacks.bulk.tooltip.update')}
                onClick={() => setBulkConfirm({ action: 'update', names: selectedNamesList })}
                className={bulkBtnClass(selectedNamesList.length > 0, 'sky')}
              >
                <Download className="h-3 w-3" />
                {t('stacks.action.update')}
              </button>
              <button
                type="button"
                disabled={busy || selectedNamesList.length === 0}
                title={t('stacks.bulk.tooltip.restart')}
                onClick={() => handleBulkStackAction('restart', selectedNamesList)}
                className={bulkBtnClass(selectedNamesList.length > 0, 'slate')}
              >
                <RotateCw className="h-3 w-3" />
                {t('stacks.action.restart')}
              </button>
              <button
                type="button"
                disabled={busy || selectedNamesList.length === 0}
                title={t('stacks.bulk.tooltip.export')}
                onClick={() => handleBulkExportStacks(selectedNamesList)}
                className={bulkBtnClass(selectedNamesList.length > 0, 'emerald')}
              >
                <Archive className="h-3 w-3" />
                {t('stacks.action.export')}
              </button>
              <button
                type="button"
                disabled={busy || selectedNamesList.length === 0}
                title={t('stacks.bulk.tooltip.prune')}
                onClick={() => setPruneTarget({ mode: 'stacks', names: selectedNamesList })}
                className={bulkBtnClass(selectedNamesList.length > 0, 'amber')}
              >
                <Eraser className="h-3 w-3" />
                {t('stacks.action.prune')}
              </button>
              <button
                type="button"
                disabled={busy || selectedNamesList.length === 0}
                title={t('stacks.bulk.tooltip.delete')}
                onClick={() => setBulkConfirm({ action: 'delete', names: selectedNamesList })}
                className={bulkBtnClass(selectedNamesList.length > 0, 'rose')}
              >
                <Trash2 className="h-3 w-3" />
                {t('bulk.action.delete')}
              </button>
            </BulkActionBar>
          </div>
        )}
      </div>
      </StickyPageHeader>

      {pageTab === 'transfer' ? (
        <StackTransferPanel stacks={stacks} onStacksChanged={() => loadStacks()} />
      ) : (
      <>
      {feedback && (
        <div
          className={`flex items-start justify-between gap-3 rounded-xl border p-3 font-mono text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
          }`}
        >
          <span className="whitespace-pre-wrap">{feedback.text}</span>
          <button
            type="button"
            title={t('stacks.tooltip.dismissFeedback')}
            aria-label={t('stacks.tooltip.dismissFeedback')}
            onClick={() => setFeedback(null)}
            className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left: Stack list */}
        <div className="space-y-3 lg:col-span-3">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-2">
          {loadingStacks && stacks.length === 0 ? (
            <LoadingSpinner compact />
          ) : stacks.length === 0 ? (
            <p className="p-4 text-center text-xs text-slate-500">
              {t('stacks.emptyListPrefix')}{' '}
              <code className="text-slate-400">/opt/stacks</code>.
              <br />
              {t('stacks.emptyListSuffix')}
            </p>
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between border-b border-slate-800/80 px-2 pb-1.5 text-[11px] text-slate-400">
                <label className="inline-flex cursor-pointer items-center gap-2">
                  <SelectAllCheckbox
                    checked={allStacksSelected}
                    indeterminate={someStacksSelected}
                    disabled={busy}
                    title={t('bulk.selectAll')}
                    ariaLabel={t('bulk.selectAll')}
                    onChange={toggleSelectAllStacks}
                  />
                  <span>{t('bulk.selectAll')}</span>
                </label>
                <span className="font-mono text-[10px]">
                  {selectedNamesList.length > 0
                    ? `${selectedNamesList.length}/${stacks.length}`
                    : stacks.length}
                </span>
              </div>
              <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5 lg:flex-col lg:gap-1 lg:overflow-x-visible lg:pb-0">
                {stacks.map((s) => {
                  const statusLabel = getStackStatusLabel(s.status, t);
                  const isChecked = selectedStackNames.has(s.name);
                  const dotColor =
                    s.status === 'running'
                      ? 'bg-emerald-400'
                      : s.status === 'partial'
                        ? 'bg-amber-400'
                        : s.status === 'stopped'
                          ? 'bg-rose-400'
                          : 'bg-slate-500';
                  return (
                    <div
                      key={s.name}
                      className={`flex shrink-0 items-center gap-1.5 rounded-lg pl-2 transition lg:w-full lg:shrink ${
                        selectedName === s.name
                          ? 'bg-sky-500/15 ring-1 ring-sky-500/30'
                          : isChecked
                            ? 'bg-sky-500/10'
                            : 'hover:bg-slate-800/80'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        disabled={busy}
                        title={t('bulk.selectItem', { name: s.name })}
                        aria-label={t('bulk.selectItem', { name: s.name })}
                        onChange={() => toggleSelectStack(s.name)}
                        className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                      />
                      <button
                        type="button"
                        title={`${s.name} — ${statusLabel} (${s.running_containers}/${s.total_containers})`}
                        onClick={() => setSelectedName(s.name)}
                        className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-r-lg py-2 pr-2.5 pl-1 text-left text-sm transition lg:py-2.5 ${
                          selectedName === s.name ? 'text-sky-300' : 'text-slate-300'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                          <Layers className="h-4 w-4 shrink-0 text-slate-400" />
                          <span className="truncate font-medium">{s.name}</span>
                        </div>
                        <StatusPill
                          status={s.status}
                          running={s.running_containers}
                          total={s.total_containers}
                        />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Right: Editor & Actions */}
      <div className="space-y-4 lg:col-span-9">
        {detail ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 p-4">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-semibold text-white">{detail.name}</h2>
                  <StatusPill
                    status={detail.status}
                    running={detail.running_containers}
                    total={detail.total_containers}
                  />
                </div>
                <p className="text-xs text-slate-400">
                  /opt/stacks/{detail.name}/{detail.compose_file}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <div className="inline-flex overflow-hidden rounded-lg bg-emerald-600 text-white">
                  <button
                    type="button"
                    disabled={busy}
                    title={t('stacks.tooltip.up')}
                    onClick={() => handleAction('up', DEFAULT_UP_OPTIONS)}
                    className="inline-flex items-center gap-1.5 bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {t('stacks.action.up')}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    title={t('stacks.tooltip.upOptions')}
                    aria-label={t('stacks.tooltip.upOptions')}
                    onClick={() => setOptionsModal('up')}
                    className="inline-flex items-center border-l border-emerald-500/50 bg-emerald-600 px-2 py-1.5 text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="inline-flex overflow-hidden rounded-lg border border-amber-500/30 bg-amber-600/20 text-amber-300">
                  <button
                    type="button"
                    disabled={busy}
                    title={t('stacks.tooltip.down')}
                    onClick={() => handleAction('down', DEFAULT_DOWN_OPTIONS)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-600/30 disabled:opacity-50"
                  >
                    <Square className="h-3.5 w-3.5" />
                    {t('stacks.action.down')}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    title={t('stacks.tooltip.downOptions')}
                    aria-label={t('stacks.tooltip.downOptions')}
                    onClick={() => setOptionsModal('down')}
                    className="inline-flex items-center border-l border-amber-500/30 px-2 py-1.5 text-amber-300 hover:bg-amber-600/30 disabled:opacity-50"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  title={t('stacks.tooltip.update')}
                  onClick={() => handleAction('update')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  {t('stacks.action.update')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  title={t('stacks.tooltip.restart')}
                  onClick={() => handleAction('restart')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  {t('stacks.action.restart')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  title={t('stacks.tooltip.save')}
                  onClick={handleSave}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  {t('stacks.action.save')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  title={t('stacks.tooltip.export')}
                  onClick={handleQuickExport}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                >
                  <Archive className="h-3.5 w-3.5" />
                  {t('stacks.action.export')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  title={t('stacks.tooltip.prune', { name: detail.name })}
                  onClick={() => setPruneTarget({ mode: 'stacks', names: [detail.name] })}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
                >
                  <Eraser className="h-3.5 w-3.5" />
                  {t('stacks.action.prune')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  title={t('stacks.tooltip.delete')}
                  aria-label={t('stacks.tooltip.delete')}
                  onClick={handleDelete}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600/20 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-600/30 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 pt-2">
              <div className="flex gap-1">
                <TabBtn
                  active={activeTab === 'compose'}
                  onClick={() => setActiveTab('compose')}
                  icon={<FileCode2 className="h-3.5 w-3.5" />}
                  label={detail.compose_file}
                  title={t('stacks.tooltip.tabCompose')}
                />
                <TabBtn
                  active={activeTab === 'env'}
                  onClick={() => setActiveTab('env')}
                  icon={<KeyRound className="h-3.5 w-3.5" />}
                  label=".env"
                  title={t('stacks.tooltip.tabEnv')}
                />
                <TabBtn
                  active={activeTab === 'logs'}
                  onClick={() => setActiveTab('logs')}
                  icon={<Terminal className="h-3.5 w-3.5" />}
                  label={t('stacks.tab.logs')}
                  title={t('stacks.tooltip.tabLogs')}
                />
              </div>
              <button
                type="button"
                disabled={busy || parsingWizard}
                title={t('stacks.tooltip.editWizard')}
                onClick={handleOpenEditWizard}
                className="mb-1.5 inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/20 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                {parsingWizard ? t('stacks.openingWizard') : t('stacks.editWithWizard')}
              </button>
            </div>

            <div className="p-4">
              {activeTab === 'compose' && (
                <div className="space-y-2">
                  <textarea
                    value={composeYaml}
                    onChange={(e) => setComposeYaml(e.target.value)}
                    spellCheck={false}
                    rows={20}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 focus:border-sky-500 focus:outline-none"
                  />
                  <p className="text-[11px] text-slate-400">{t('stacks.composeEnvTip')}</p>
                </div>
              )}
              {activeTab === 'env' && (
                <div className="space-y-2.5">
                  <div className="space-y-1.5 rounded-lg border border-sky-500/25 bg-sky-500/10 px-3.5 py-2.5 text-[11px] text-sky-100">
                    <div className="flex items-center gap-1.5 font-semibold text-sky-300">
                      <KeyRound className="h-3.5 w-3.5 shrink-0" />
                      <span>{t('stacks.envGuide.title')}</span>
                    </div>
                    <ul className="list-disc space-y-1 pl-4 text-sky-100/90">
                      <li>{t('stacks.envGuide.define')}</li>
                      <li>{t('stacks.envGuide.use')}</li>
                      <li>{t('stacks.envGuide.global')}</li>
                    </ul>
                  </div>
                  <textarea
                    value={envContent}
                    onChange={(e) => setEnvContent(e.target.value)}
                    placeholder="KEY=value"
                    spellCheck={false}
                    rows={16}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 focus:border-sky-500 focus:outline-none"
                  />
                </div>
              )}
              {activeTab === 'logs' && (() => {
                const presetList: number[] = Array.from(STACK_LOGS_REFRESH_PRESETS);
                if (!presetList.includes(logsRefreshSecs)) {
                  const nonZero = presetList.filter((v) => v > 0);
                  nonZero.push(logsRefreshSecs);
                  nonZero.sort((a, b) => a - b);
                  presetList.splice(0, presetList.length, ...nonZero, 0);
                }
                const autoActive = !logsPaused && logsRefreshSecs > 0;
                const statusText =
                  logsRefreshSecs === 0
                    ? t('stacks.logs.manual')
                    : logsPaused
                      ? t('stacks.logs.paused')
                      : t('stacks.logs.autoEvery', { secs: logsRefreshSecs });
                const updatedLabel = logsUpdatedAt
                  ? t('stacks.logs.updatedAt', {
                      time: new Date(logsUpdatedAt * 1000).toLocaleTimeString(),
                    })
                  : null;
                return (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            autoActive
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : 'bg-amber-500/15 text-amber-400'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              autoActive ? 'animate-pulse bg-emerald-400' : 'bg-amber-400'
                            }`}
                          />
                          {statusText}
                        </span>
                        {updatedLabel && (
                          <span className="text-[11px] text-slate-400">{updatedLabel}</span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400">
                          <span>{t('stacks.logs.intervalLabel')}</span>
                          <select
                            value={logsRefreshSecs}
                            onChange={(e) => handleLogsIntervalChange(Number(e.target.value))}
                            className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                          >
                            {presetList.map((sec) => (
                              <option key={sec} value={sec}>
                                {sec === 0
                                  ? t('stacks.logs.intervalManual')
                                  : t('stacks.logs.intervalSeconds', { secs: sec })}
                              </option>
                            ))}
                          </select>
                        </label>
                        {logsRefreshSecs > 0 && (
                          <button
                            type="button"
                            title={
                              logsPaused
                                ? t('stacks.logs.tooltip.resume')
                                : t('stacks.logs.tooltip.pause')
                            }
                            onClick={() => setLogsPaused((p) => !p)}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                          >
                            {logsPaused ? (
                              <Play className="h-3 w-3 text-emerald-400" />
                            ) : (
                              <Pause className="h-3 w-3 text-amber-400" />
                            )}
                            {logsPaused ? t('stacks.logs.resume') : t('stacks.logs.pause')}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={logsLoading || !selectedName}
                          title={t('stacks.logs.tooltip.refreshNow')}
                          onClick={() => {
                            if (selectedName) fetchStackLogs(selectedName);
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                        >
                          <RefreshCw className={`h-3 w-3 ${logsLoading ? 'animate-spin' : ''}`} />
                          {t('stacks.logs.refreshNow')}
                        </button>
                      </div>
                    </div>

                    {logsError && (
                      <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                        {logsError}
                      </div>
                    )}

                    <div
                      ref={logsContainerRef}
                      className="h-[55dvh] overflow-auto rounded-lg border border-slate-800 bg-black p-3 font-mono text-xs whitespace-pre-wrap text-slate-200 sm:h-[460px]"
                    >
                      {logs || (logsLoading ? t('stacks.waitingLogs') : t('stacks.logs.empty'))}
                      <div ref={logsEndRef} />
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
        ) : (loadingStacks && stacks.length === 0) || (loadingDetail && !detail) ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70">
            <LoadingSpinner />
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-800 p-10 text-center">
            <p className="text-sm text-slate-400">{t('stacks.emptyStateTitle')}</p>
            <button
              type="button"
              title={t('stacks.tooltip.newStack')}
              onClick={() => setNewModalMode('wizard')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('stacks.newStack')}
            </button>
          </div>
        )}
      </div>
      </div>
      </>
      )}

      {newModalMode && (
        <NewStackModal
          initialMode={newModalMode}
          baseDomain={baseDomain}
          onClose={() => setNewModalMode(null)}
          onCreated={async (createdName, deployed, proxyDomain, proxyWarning, output) => {
            setNewModalMode(null);
            await loadStacks();
            setSelectedName(createdName);
            const parts = [
              deployed
                ? t('stacks.createdAndDeployed', { name: createdName })
                : t('stacks.created', { name: createdName }),
            ];
            if (proxyDomain) {
              parts.push(t('stacks.createdWithProxy', { domain: proxyDomain }));
            }
            if (proxyWarning) {
              parts.push(t('stacks.proxyWarning', { warning: proxyWarning }));
            }
            if (deployed) {
              const modalLines = [...parts];
              if (output) modalLines.push('', output);
              setExecModal({
                stackName: createdName,
                action: 'up',
                command: buildComposeCommandPreview('up', DEFAULT_UP_OPTIONS),
                status: 'ok',
                output: modalLines.join('\n'),
              });
            } else {
              setFeedback({
                type: 'ok',
                text: parts.join('\n'),
              });
            }
          }}
        />
      )}

      {editWizardData && (
        <NewStackModal
          editStack={editWizardData}
          baseDomain={baseDomain}
          onClose={() => setEditWizardData(null)}
          onApplyToEditor={(nextYaml, nextEnv) => {
            setComposeYaml(nextYaml);
            setEnvContent(nextEnv);
            setActiveTab('compose');
            setEditWizardData(null);
          }}
          onSaved={async (savedName, deployed, output) => {
            setEditWizardData(null);
            await loadStacks();
            await loadDetail(savedName);
            if (deployed) {
              const modalLines = [t('stacks.savedAndDeployed', { name: savedName })];
              if (output) modalLines.push('', output);
              setExecModal({
                stackName: savedName,
                action: 'up',
                command: buildComposeCommandPreview('up', DEFAULT_UP_OPTIONS),
                status: 'ok',
                output: modalLines.join('\n'),
              });
            } else {
              setFeedback({
                type: 'ok',
                text: t('stacks.saved'),
              });
            }
          }}
        />
      )}

      {optionsModal && selectedName && (
        <ComposeOptionsModal
          mode={optionsModal}
          stackName={selectedName}
          onClose={() => setOptionsModal(null)}
          onExecute={(opts) => handleAction(optionsModal, opts)}
        />
      )}

      {bulkConfirm && (
        <BulkConfirmModal
          title={t(
            bulkConfirm.action === 'delete'
              ? 'stacks.bulk.modal.deleteTitle'
              : 'stacks.bulk.modal.updateTitle',
            { count: bulkConfirm.names.length }
          )}
          description={t(
            bulkConfirm.action === 'delete'
              ? 'stacks.bulk.modal.deleteDesc'
              : 'stacks.bulk.modal.updateDesc',
            { count: bulkConfirm.names.length }
          )}
          warning={
            bulkConfirm.action === 'delete' ? t('stacks.bulk.modal.deleteWarn') : undefined
          }
          items={bulkConfirm.names}
          confirmLabel={t(
            bulkConfirm.action === 'delete'
              ? 'stacks.bulk.modal.deleteConfirm'
              : 'stacks.bulk.modal.updateConfirm',
            { count: bulkConfirm.names.length }
          )}
          confirmVariant={bulkConfirm.action === 'delete' ? 'danger' : 'primary'}
          busy={busy}
          onConfirm={() => handleBulkStackAction(bulkConfirm.action, bulkConfirm.names)}
          onClose={() => setBulkConfirm(null)}
        />
      )}

      {pruneTarget && (
        <DockerPruneModal
          options={pruneOpts}
          stackNames={pruneTarget.mode === 'stacks' ? pruneTarget.names : undefined}
          onChange={setPruneOpts}
          onConfirm={handleRunPrune}
          onClose={() => setPruneTarget(null)}
        />
      )}

      {bulkExecModal && (
        <ExecutionOutputModal
          state={bulkExecModal}
          onClose={() => {
            if (bulkExecModal.status !== 'running') {
              setBulkExecModal(null);
            }
          }}
        />
      )}

      {execModal && (
        <ExecutionOutputModal
          state={{
            title: `${execModal.stackName} — ${t(`stacks.action.${execModal.action}`)}`,
            command: execModal.command,
            status: execModal.status,
            output: execModal.output,
          }}
          onClose={() => {
            if (execModal.status !== 'running') {
              setExecModal(null);
            }
          }}
        />
      )}
    </div>
  );
}

function getStackStatusLabel(status: string, t: (key: any) => string): string {
  if (status === 'running') return t('stacks.status.running');
  if (status === 'partial') return t('stacks.status.partial');
  if (status === 'stopped') return t('stacks.status.stopped');
  return t('stacks.status.inactive');
}

function StatusPill({
  status,
  running,
  total,
}: {
  status: string;
  running: number;
  total: number;
}) {
  const { t } = useI18n();
  const label = getStackStatusLabel(status, t);
  const styles =
    status === 'running'
      ? 'bg-emerald-500/15 text-emerald-400'
      : status === 'partial'
        ? 'bg-amber-500/15 text-amber-400'
        : status === 'stopped'
          ? 'bg-rose-500/15 text-rose-400'
          : 'bg-slate-800 text-slate-400';
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${styles}`}
    >
      <span>{label}</span>
      {total > 0 && (
        <span className="font-mono text-[10px] opacity-85">
          {running}/{total}
        </span>
      )}
    </span>
  );
}

function TabBtn({
  active,
  onClick,
  icon,
  label,
  title,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium transition ${
        active
          ? 'border-sky-400 text-sky-300'
          : 'border-transparent text-slate-400 hover:text-slate-200'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function ComposeOptionsModal({
  mode,
  stackName,
  onClose,
  onExecute,
}: {
  mode: 'up' | 'down';
  stackName: string;
  onClose: () => void;
  onExecute: (options: StackActionOptions) => void;
}) {
  const { t } = useI18n();
  const [upOpts, setUpOpts] = useState<StackUpOptions>({ ...DEFAULT_UP_OPTIONS });
  const [downOpts, setDownOpts] = useState<StackDownOptions>({ ...DEFAULT_DOWN_OPTIONS });

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const currentOpts: StackActionOptions = mode === 'up' ? upOpts : downOpts;
  const preview = buildComposeCommandPreview(mode, currentOpts);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            {mode === 'up' ? (
              <Play className="h-4 w-4 text-emerald-400" />
            ) : (
              <Square className="h-4 w-4 text-amber-400" />
            )}
            <h3 className="text-sm font-semibold text-white">
              {mode === 'up'
                ? t('stacks.options.upTitle', { name: stackName })
                : t('stacks.options.downTitle', { name: stackName })}
            </h3>
          </div>
          <button
            type="button"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
          {mode === 'up' ? (
            <div className="space-y-2.5">
              <OptionCheckbox
                checked={upOpts.remove_orphans}
                onChange={(checked) => setUpOpts((p) => ({ ...p, remove_orphans: checked }))}
                label={t('stacks.options.removeOrphans')}
                description={t('stacks.options.removeOrphansDesc')}
              />
              <OptionCheckbox
                checked={upOpts.force_recreate}
                onChange={(checked) =>
                  setUpOpts((p) => ({
                    ...p,
                    force_recreate: checked,
                    no_recreate: checked ? false : p.no_recreate,
                  }))
                }
                label={t('stacks.options.forceRecreate')}
                description={t('stacks.options.forceRecreateDesc')}
              />
              <OptionCheckbox
                checked={upOpts.no_recreate}
                onChange={(checked) =>
                  setUpOpts((p) => ({
                    ...p,
                    no_recreate: checked,
                    force_recreate: checked ? false : p.force_recreate,
                  }))
                }
                label={t('stacks.options.noRecreate')}
                description={t('stacks.options.noRecreateDesc')}
              />
              <OptionCheckbox
                checked={upOpts.build}
                onChange={(checked) => setUpOpts((p) => ({ ...p, build: checked }))}
                label={t('stacks.options.build')}
                description={t('stacks.options.buildDesc')}
              />
              <OptionCheckbox
                checked={upOpts.pull_always}
                onChange={(checked) => setUpOpts((p) => ({ ...p, pull_always: checked }))}
                label={t('stacks.options.pullAlways')}
                description={t('stacks.options.pullAlwaysDesc')}
              />
            </div>
          ) : (
            <div className="space-y-2.5">
              <OptionCheckbox
                checked={downOpts.remove_orphans}
                onChange={(checked) => setDownOpts((p) => ({ ...p, remove_orphans: checked }))}
                label={t('stacks.options.removeOrphans')}
                description={t('stacks.options.removeOrphansDesc')}
              />
              <OptionCheckbox
                checked={downOpts.volumes}
                danger
                onChange={(checked) => setDownOpts((p) => ({ ...p, volumes: checked }))}
                label={t('stacks.options.volumes')}
                description={t('stacks.options.volumesDesc')}
              />
              <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                <label className="mb-1.5 block text-xs font-medium text-slate-200">
                  {t('stacks.options.rmi')}
                </label>
                <select
                  value={downOpts.rmi}
                  onChange={(e) =>
                    setDownOpts((p) => ({ ...p, rmi: e.target.value as StackRmiMode }))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                >
                  <option value="none">{t('stacks.options.rmiNone')}</option>
                  <option value="local">{t('stacks.options.rmiLocal')}</option>
                  <option value="all">{t('stacks.options.rmiAll')}</option>
                </select>
              </div>
            </div>
          )}

          <div className="space-y-1">
            <div className="text-[11px] font-medium text-slate-400">
              {t('stacks.options.commandPreview')}
            </div>
            <div className="overflow-x-auto rounded-lg border border-slate-800 bg-black px-3 py-2 font-mono text-xs text-emerald-300">
              $ {preview}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
          <button
            type="button"
            title={t('common.cancel')}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            title={`${mode === 'up' ? t('stacks.options.runUp') : t('stacks.options.runDown')} (${preview})`}
            onClick={() => onExecute(currentOpts)}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-white ${
              mode === 'up'
                ? 'bg-emerald-600 hover:bg-emerald-500'
                : 'bg-amber-600 hover:bg-amber-500'
            }`}
          >
            {mode === 'up' ? (
              <Play className="h-3.5 w-3.5" />
            ) : (
              <Square className="h-3.5 w-3.5" />
            )}
            {mode === 'up' ? t('stacks.options.runUp') : t('stacks.options.runDown')}
          </button>
        </div>
      </div>
    </div>
  );
}

function OptionCheckbox({
  checked,
  onChange,
  label,
  description,
  danger,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description: string;
  danger?: boolean;
}) {
  return (
    <label
      className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-xs transition ${
        danger && checked
          ? 'border-rose-500/40 bg-rose-500/10'
          : 'border-slate-800 bg-slate-950/70 hover:border-slate-700'
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 shrink-0"
      />
      <div className="min-w-0">
        <div
          className={`flex items-center gap-1.5 font-medium ${
            danger && checked ? 'text-rose-300' : 'text-slate-200'
          }`}
        >
          {danger && checked && <AlertTriangle className="h-3.5 w-3.5 shrink-0" />}
          <span>{label}</span>
        </div>
        <p className="mt-0.5 text-[11px] text-slate-400">{description}</p>
      </div>
    </label>
  );
}
