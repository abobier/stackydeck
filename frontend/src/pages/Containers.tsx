import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Pause,
  Square,
  RotateCw,
  Trash2,
  Terminal as TerminalIcon,
  FileText,
  RefreshCw,
  Shield,
  X,
  Loader2,
  Download,
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
} from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { apiRequest, formatBytes, wsUrl } from '../api';
import ExecutionOutputModal, { type ExecutionOutputState } from '../components/ExecutionOutputModal';
import {
  BulkActionBar,
  BulkConfirmModal,
  SelectAllCheckbox,
  bulkBtnClass,
} from '../components/BulkActionBar';
import LoadingSpinner from '../components/LoadingSpinner';
import StickyPageHeader from '../components/StickyPageHeader';
import {
  DEFAULT_STACK_LOGS_REFRESH_SECS,
  STACK_LOGS_REFRESH_PRESETS,
  normalizeLogsRefreshSecs,
} from '../composeActions';
import { useI18n } from '../i18n';
import type {
  AppSettings,
  BulkContainerActionResponse,
  ContainerInfo,
  ContainerUpdatesResponse,
  ContainerUpdateStatus,
} from '../types';

interface PruneOptionsState {
  containers: boolean;
  images: boolean;
  all_unused_images: boolean;
  volumes: boolean;
  networks: boolean;
}

interface UpdateAllResponse {
  ok: boolean;
  command: string;
  updated_stacks: string[];
  updated_standalone: string[];
  skipped_stacks: string[];
  errors: string[];
  output: string;
}

interface UpdateOneResponse {
  ok: boolean;
  container: string;
  image: string;
  mode: 'compose' | 'standalone' | string;
  command: string;
  output: string;
}

function shortDigest(digest?: string | null): string {
  if (!digest) return '—';
  const trimmed = digest.trim();
  return trimmed.length > 19 ? trimmed.slice(0, 19) : trimmed;
}

function buildUpdateOneCommandPreview(c: ContainerInfo): string {
  if (c.stack && c.service) {
    return `docker compose -p ${c.stack} pull ${c.service} && docker compose -p ${c.stack} up -d --no-deps ${c.service}`;
  }
  return `docker pull ${c.image} && docker restart ${c.name}`;
}

interface PruneResponse {
  ok: boolean;
  command: string;
  containers_deleted: number;
  images_deleted: number;
  volumes_deleted: number;
  networks_deleted: number;
  space_reclaimed_bytes: number;
  output: string;
}

function buildPruneCommandPreview(opts: PruneOptionsState): string {
  const parts: string[] = [];
  if (opts.containers) parts.push('docker container prune -f');
  if (opts.images) {
    parts.push(opts.all_unused_images ? 'docker image prune -a -f' : 'docker image prune -f');
  }
  if (opts.volumes) parts.push('docker volume prune -a -f');
  if (opts.networks) parts.push('docker network prune -f');
  return parts.join(' && ');
}

export default function Containers() {
  const { locale, t } = useI18n();
  const [containers, setContainers] = useState<ContainerInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string | null>(null);

  const [logsTarget, setLogsTarget] = useState<ContainerInfo | null>(null);
  const [execTarget, setExecTarget] = useState<ContainerInfo | null>(null);

  const [showUpdateAllModal, setShowUpdateAllModal] = useState(false);
  const [includeStoppedStacks, setIncludeStoppedStacks] = useState(false);
  const [showPruneModal, setShowPruneModal] = useState(false);
  const [pruneOpts, setPruneOpts] = useState<PruneOptionsState>({
    containers: true,
    images: true,
    all_unused_images: true,
    volumes: false,
    networks: false,
  });
  const [execModal, setExecModal] = useState<ExecutionOutputState | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  const [updatesMap, setUpdatesMap] = useState<Record<string, ContainerUpdateStatus>>({});
  const [updatesAvailableCount, setUpdatesAvailableCount] = useState(0);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateTarget, setUpdateTarget] = useState<ContainerInfo | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkConfirm, setBulkConfirm] = useState<{
    action: 'update' | 'delete';
    targets: ContainerInfo[];
  } | null>(null);

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(containers.filter((c) => !c.is_system).map((c) => c.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [containers]);

  const loadContainerUpdates = async (force = false) => {
    setCheckingUpdates(true);
    try {
      const data = await apiRequest<ContainerUpdatesResponse>(
        `/api/containers/updates${force ? '?force=true' : ''}`,
        { cache: 'no-store' }
      );
      setUpdatesMap(data.items || {});
      setUpdatesAvailableCount(data.updates_available || 0);
    } catch {
      // ignore optional registry check errors
    } finally {
      setCheckingUpdates(false);
    }
  };

  const loadContainers = async (withStats = true) => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiRequest<ContainerInfo[]>(
        `/api/containers?stats=${withStats ? 'true' : 'false'}`
      );
      setContainers(data);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadContainers(true);
    loadContainerUpdates(false);
  }, []);

  const act = async (id: string, action: 'start' | 'stop' | 'restart' | 'delete') => {
    try {
      if (action === 'delete') {
        if (!window.confirm(t('containers.confirmDelete'))) return;
        await apiRequest(`/api/containers/${id}?force=true`, { method: 'DELETE' });
      } else {
        await apiRequest(`/api/containers/${id}/${action}`, { method: 'POST' });
      }
      await loadContainers(true);
    } catch (e: any) {
      setError(e.message);
    }
  };

  const handleRunUpdateAll = async () => {
    const commandPreview = includeStoppedStacks
      ? t('containers.updateAllModal.commandAll')
      : t('containers.updateAllModal.commandRunning');
    setShowUpdateAllModal(false);
    setBulkBusy(true);
    setExecModal({
      title: t('containers.updateAllModal.title'),
      command: commandPreview,
      status: 'running',
      output: '',
      runningHint: t('containers.updateAllModal.runningHint'),
    });
    try {
      const res = await apiRequest<UpdateAllResponse>('/api/containers/update-all', {
        method: 'POST',
        body: JSON.stringify({ include_stopped_stacks: includeStoppedStacks }),
      });
      setExecModal({
        title: t('containers.updateAllModal.title'),
        command: res.command || commandPreview,
        status: res.ok ? 'ok' : 'err',
        output: res.output || '',
      });
      await loadContainers(true);
      await loadContainerUpdates(true);
    } catch (e: any) {
      setExecModal({
        title: t('containers.updateAllModal.title'),
        command: commandPreview,
        status: 'err',
        output: e?.message || String(e),
      });
    } finally {
      setBulkBusy(false);
    }
  };

  const handleRunUpdateContainer = async (target: ContainerInfo) => {
    const commandPreview = buildUpdateOneCommandPreview(target);
    const modalTitle = t('containers.updateOneModal.title', { name: target.name });
    setUpdateTarget(null);
    setUpdatingId(target.id);
    setExecModal({
      title: modalTitle,
      command: commandPreview,
      status: 'running',
      output: '',
      runningHint: t('containers.updateOneModal.runningHint'),
    });
    try {
      const res = await apiRequest<UpdateOneResponse>(`/api/containers/${target.id}/update`, {
        method: 'POST',
      });
      setExecModal({
        title: modalTitle,
        command: res.command || commandPreview,
        status: res.ok ? 'ok' : 'err',
        output: res.output || '',
      });
      await loadContainers(true);
      await loadContainerUpdates(true);
    } catch (e: any) {
      setExecModal({
        title: modalTitle,
        command: commandPreview,
        status: 'err',
        output: e?.message || String(e),
      });
    } finally {
      setUpdatingId(null);
    }
  };

  const handleRunPrune = async () => {
    const commandPreview = buildPruneCommandPreview(pruneOpts);
    if (!commandPreview) return;
    setShowPruneModal(false);
    setBulkBusy(true);
    setExecModal({
      title: t('containers.pruneModal.title'),
      command: commandPreview,
      status: 'running',
      output: '',
      runningHint: t('containers.pruneModal.runningHint'),
    });
    try {
      const res = await apiRequest<PruneResponse>('/api/containers/prune', {
        method: 'POST',
        body: JSON.stringify(pruneOpts),
      });
      setExecModal({
        title: t('containers.pruneModal.title'),
        command: res.command || commandPreview,
        status: res.ok ? 'ok' : 'err',
        output: res.output || '',
      });
      await loadContainers(true);
    } catch (e: any) {
      setExecModal({
        title: t('containers.pruneModal.title'),
        command: commandPreview,
        status: 'err',
        output: e?.message || String(e),
      });
    } finally {
      setBulkBusy(false);
    }
  };

  const filtered = containers.filter(
    (c) =>
      c.name.toLowerCase().includes(filter.toLowerCase()) ||
      c.image.toLowerCase().includes(filter.toLowerCase()) ||
      (c.stack ?? '').toLowerCase().includes(filter.toLowerCase())
  );

  const userContainers = filtered.filter((c) => !c.is_system);
  const systemContainers = filtered.filter((c) => c.is_system);

  const selectedContainers = containers.filter((c) => !c.is_system && selectedIds.has(c.id));
  const visibleSelectedCount = userContainers.filter((c) => selectedIds.has(c.id)).length;
  const allVisibleSelected =
    userContainers.length > 0 && visibleSelectedCount === userContainers.length;
  const someVisibleSelected =
    visibleSelectedCount > 0 && visibleSelectedCount < userContainers.length;

  const toggleSelectContainer = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllContainers = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const c of userContainers) next.delete(c.id);
      } else {
        for (const c of userContainers) next.add(c.id);
      }
      return next;
    });
  };

  const handleBulkContainerAction = async (
    action: 'start' | 'stop' | 'restart' | 'update' | 'delete',
    targets: ContainerInfo[]
  ) => {
    if (targets.length === 0) return;
    const ids = targets.map((c) => c.id);
    const titleKey =
      action === 'start'
        ? 'containers.bulk.modal.startTitle'
        : action === 'stop'
          ? 'containers.bulk.modal.stopTitle'
          : action === 'restart'
            ? 'containers.bulk.modal.restartTitle'
            : action === 'update'
              ? 'containers.bulk.modal.updateTitle'
              : 'containers.bulk.modal.deleteTitle';
    const title = t(titleKey, { count: targets.length });
    const commandPreview =
      action === 'delete'
        ? `docker rm -f <${targets.length} container(s)>`
        : action === 'update'
          ? `docker compose pull/up & docker pull/restart (${targets.length} container(s))`
          : `docker ${action} <${targets.length} container(s)>`;

    setBulkConfirm(null);
    setBulkBusy(true);
    setExecModal({
      title,
      command: commandPreview,
      status: 'running',
      output: '',
      runningHint: t('containers.bulk.runningHint'),
    });
    try {
      const res = await apiRequest<BulkContainerActionResponse>('/api/containers/bulk', {
        method: 'POST',
        body: JSON.stringify({ ids, action }),
      });
      setExecModal({
        title,
        command: res.command || commandPreview,
        status: res.ok ? 'ok' : 'err',
        output: res.output || '',
      });
      if (action === 'delete') {
        setSelectedIds(new Set());
      }
      await loadContainers(true);
      if (action === 'update') {
        await loadContainerUpdates(true);
      }
    } catch (e: any) {
      setExecModal({
        title,
        command: commandPreview,
        status: 'err',
        output: e?.message || String(e),
      });
    } finally {
      setBulkBusy(false);
    }
  };

  const renderUpdateBadge = (c: ContainerInfo, isProtected: boolean) => {
    if (isProtected) return null;
    const info = updatesMap[c.id];
    if (info?.update_available) {
      return (
        <div className="mt-1">
          <span
            title={t('containers.updates.tooltip.available', {
              local: shortDigest(info.local_digest),
              remote: shortDigest(info.remote_digest),
            })}
            className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-sans text-[10px] font-medium text-emerald-300 ring-1 ring-emerald-500/35"
          >
            <ArrowUpCircle className="h-2.5 w-2.5 shrink-0" />
            {t('containers.updates.available')}
          </span>
        </div>
      );
    }
    if (info?.status === 'up_to_date') {
      return (
        <div className="mt-1">
          <span
            title={t('containers.updates.tooltip.upToDate', {
              digest: shortDigest(info.local_digest),
            })}
            className="inline-flex items-center gap-1 font-sans text-[10px] text-slate-500"
          >
            <CheckCircle2 className="h-2.5 w-2.5 shrink-0 text-emerald-500/70" />
            {t('containers.updates.upToDate')}
          </span>
        </div>
      );
    }
    if (checkingUpdates) {
      return (
        <div className="mt-1 inline-flex items-center gap-1 font-sans text-[10px] text-slate-500">
          <Loader2 className="h-2.5 w-2.5 animate-spin text-sky-400" />
          {t('containers.updates.checking')}
        </div>
      );
    }
    return null;
  };

  const renderRows = (list: ContainerInfo[], isProtected: boolean) =>
    list.map((c) => {
      const running = c.state === 'running';
      const updateInfo = updatesMap[c.id];
      const hasUpdate = Boolean(!isProtected && updateInfo?.update_available);
      const isSelected = !isProtected && selectedIds.has(c.id);
      return (
        <tr
          key={c.id}
          className={isSelected ? 'bg-sky-500/10 hover:bg-sky-500/15' : 'hover:bg-slate-800/40'}
        >
          {!isProtected && (
            <td className="w-10 px-4 py-3">
              <input
                type="checkbox"
                checked={isSelected}
                disabled={bulkBusy}
                title={t('bulk.selectItem', { name: c.name })}
                aria-label={t('bulk.selectItem', { name: c.name })}
                onChange={() => toggleSelectContainer(c.id)}
                className="h-4 w-4 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
              />
            </td>
          )}
          <td className="px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="font-medium text-white">{c.name}</span>
              {isProtected && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-amber-500/30">
                  <Shield className="h-2.5 w-2.5" />
                  {t('containers.protected')}
                </span>
              )}
            </div>
            <div className="text-[11px] text-slate-400">
              {c.short_id} {c.stack ? `• stack: ${c.stack}` : ''}
            </div>
          </td>
          <td className="max-w-[240px] px-4 py-3 font-mono text-xs text-slate-300">
            <div className="truncate" title={c.image}>
              {c.image}
            </div>
            {renderUpdateBadge(c, isProtected)}
          </td>
          <td className="px-4 py-3">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                running
                  ? 'bg-emerald-500/15 text-emerald-400'
                  : 'bg-slate-800 text-slate-400'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  running ? 'bg-emerald-400' : 'bg-slate-500'
                }`}
              />
              {c.state}
            </span>
            <div className="mt-0.5 text-[11px] text-slate-500">{c.status}</div>
          </td>
          <td className="px-4 py-3 font-mono text-xs">
            {c.stats ? (
              <div>
                <div className="text-sky-300">{c.stats.cpu_percent} % CPU</div>
                <div className="text-violet-300">
                  {formatBytes(c.stats.mem_used_bytes, locale)} ({c.stats.mem_percent}%)
                </div>
              </div>
            ) : (
              <span className="text-slate-500">—</span>
            )}
          </td>
          <td className="px-4 py-3 font-mono text-[11px] text-slate-300">
            {c.ports
              .filter((p) => p.public_port)
              .map((p, i) => (
                <div key={i}>
                  {p.ip ? `${p.ip}:` : ''}
                  {p.public_port}→{p.private_port}/{p.proto}
                </div>
              ))}
            {c.ports.filter((p) => p.public_port).length === 0 && (
              <span className="text-slate-500">{t('containers.internalPort')}</span>
            )}
          </td>
          <td className="px-4 py-3">
            <div className="flex justify-end gap-1.5">
              {!isProtected && (
                <>
                  {!running ? (
                    <IconBtn
                      title={t('containers.action.start')}
                      onClick={() => act(c.id, 'start')}
                      color="text-emerald-400"
                    >
                      <Play className="h-3.5 w-3.5" />
                    </IconBtn>
                  ) : (
                    <>
                      <IconBtn
                        title={t('containers.action.terminal')}
                        onClick={() => setExecTarget(c)}
                        color="text-sky-400"
                      >
                        <TerminalIcon className="h-3.5 w-3.5" />
                      </IconBtn>
                      <IconBtn
                        title={t('containers.action.stop')}
                        onClick={() => act(c.id, 'stop')}
                        color="text-amber-400"
                      >
                        <Square className="h-3.5 w-3.5" />
                      </IconBtn>
                    </>
                  )}
                  <IconBtn
                    title={
                      hasUpdate
                        ? t('containers.action.updateAvailable')
                        : t('containers.action.update')
                    }
                    onClick={() => setUpdateTarget(c)}
                    disabled={bulkBusy || updatingId === c.id}
                    color={hasUpdate ? 'text-emerald-300' : 'text-sky-400'}
                    extraClass={
                      hasUpdate
                        ? 'bg-emerald-500/20 ring-1 ring-emerald-500/40 hover:bg-emerald-500/30'
                        : undefined
                    }
                  >
                    {updatingId === c.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ArrowUpCircle className="h-3.5 w-3.5" />
                    )}
                  </IconBtn>
                  <IconBtn
                    title={t('containers.action.restart')}
                    onClick={() => act(c.id, 'restart')}
                    color="text-slate-200"
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                  </IconBtn>
                </>
              )}
              <IconBtn
                title={t('containers.action.logs')}
                onClick={() => setLogsTarget(c)}
                color="text-violet-300"
              >
                <FileText className="h-3.5 w-3.5" />
              </IconBtn>
              {!isProtected && (
                <IconBtn
                  title={t('containers.action.delete')}
                  onClick={() => act(c.id, 'delete')}
                  color="text-rose-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </IconBtn>
              )}
            </div>
          </td>
        </tr>
      );
    });

  const renderMobileCards = (list: ContainerInfo[], isProtected: boolean) => (
    <div className="space-y-2.5 lg:hidden">
      {!isProtected && list.length > 0 && (
        <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2 text-xs text-slate-300">
          <SelectAllCheckbox
            checked={allVisibleSelected}
            indeterminate={someVisibleSelected}
            disabled={bulkBusy}
            title={t('bulk.selectAll')}
            ariaLabel={t('bulk.selectAll')}
            onChange={toggleSelectAllContainers}
          />
          <span>{t('bulk.selectAll')}</span>
        </label>
      )}
      {list.map((c) => {
        const running = c.state === 'running';
        const updateInfo = updatesMap[c.id];
        const hasUpdate = Boolean(!isProtected && updateInfo?.update_available);
        const isSelected = !isProtected && selectedIds.has(c.id);
        return (
          <div
            key={c.id}
            className={`rounded-xl border p-3.5 text-xs ${
              isProtected
                ? 'border-amber-500/20 bg-slate-900/60'
                : isSelected
                  ? 'border-sky-500/45 bg-sky-500/10'
                  : 'border-slate-800 bg-slate-900/70'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-2.5">
                {!isProtected && (
                  <input
                    type="checkbox"
                    checked={isSelected}
                    disabled={bulkBusy}
                    title={t('bulk.selectItem', { name: c.name })}
                    aria-label={t('bulk.selectItem', { name: c.name })}
                    onChange={() => toggleSelectContainer(c.id)}
                    className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                  />
                )}
                <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-sm font-medium text-white">{c.name}</span>
                  {isProtected && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-amber-500/30">
                      <Shield className="h-2.5 w-2.5" />
                      {t('containers.protected')}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-slate-400">
                  {c.image}
                </div>
                {renderUpdateBadge(c, isProtected)}
                <div className="text-[11px] text-slate-500">
                  {c.short_id} {c.stack ? `• stack: ${c.stack}` : ''}
                </div>
                </div>
              </div>
              <span
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  running ? 'bg-emerald-500/15 text-emerald-400' : 'bg-slate-800 text-slate-400'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    running ? 'bg-emerald-400' : 'bg-slate-500'
                  }`}
                />
                {c.state}
              </span>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-2.5">
              <div className="flex flex-wrap gap-3 font-mono text-[11px]">
                {c.stats ? (
                  <>
                    <span className="text-sky-300">{c.stats.cpu_percent} % CPU</span>
                    <span className="text-violet-300">
                      {formatBytes(c.stats.mem_used_bytes, locale)} ({c.stats.mem_percent}%)
                    </span>
                  </>
                ) : (
                  <span className="text-slate-500">{c.status}</span>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {!isProtected && (
                  <>
                    {!running ? (
                      <IconBtn
                        title={t('containers.action.start')}
                        onClick={() => act(c.id, 'start')}
                        color="text-emerald-400"
                        touch
                      >
                        <Play className="h-4 w-4" />
                      </IconBtn>
                    ) : (
                      <>
                        <IconBtn
                          title={t('containers.action.terminal')}
                          onClick={() => setExecTarget(c)}
                          color="text-sky-400"
                          touch
                        >
                          <TerminalIcon className="h-4 w-4" />
                        </IconBtn>
                        <IconBtn
                          title={t('containers.action.stop')}
                          onClick={() => act(c.id, 'stop')}
                          color="text-amber-400"
                          touch
                        >
                          <Square className="h-4 w-4" />
                        </IconBtn>
                      </>
                    )}
                    <IconBtn
                      title={
                        hasUpdate
                          ? t('containers.action.updateAvailable')
                          : t('containers.action.update')
                      }
                      onClick={() => setUpdateTarget(c)}
                      disabled={bulkBusy || updatingId === c.id}
                      color={hasUpdate ? 'text-emerald-300' : 'text-sky-400'}
                      extraClass={
                        hasUpdate
                          ? 'bg-emerald-500/20 ring-1 ring-emerald-500/40 hover:bg-emerald-500/30'
                          : undefined
                      }
                      touch
                    >
                      {updatingId === c.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ArrowUpCircle className="h-4 w-4" />
                      )}
                    </IconBtn>
                    <IconBtn
                      title={t('containers.action.restart')}
                      onClick={() => act(c.id, 'restart')}
                      color="text-slate-200"
                      touch
                    >
                      <RotateCw className="h-4 w-4" />
                    </IconBtn>
                  </>
                )}
                <IconBtn
                  title={t('containers.action.logs')}
                  onClick={() => setLogsTarget(c)}
                  color="text-violet-300"
                  touch
                >
                  <FileText className="h-4 w-4" />
                </IconBtn>
                {!isProtected && (
                  <IconBtn
                    title={t('containers.action.delete')}
                    onClick={() => act(c.id, 'delete')}
                    color="text-rose-400"
                    touch
                  >
                    <Trash2 className="h-4 w-4" />
                  </IconBtn>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="space-y-5">
      <StickyPageHeader className="space-y-3" withDivider>
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t('containers.filterPlaceholder')}
          className="w-full rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none sm:max-w-sm"
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            title={t('containers.tooltip.checkUpdates')}
            onClick={() => loadContainerUpdates(true)}
            disabled={checkingUpdates}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <ArrowUpCircle className={`h-3.5 w-3.5 ${checkingUpdates ? 'animate-pulse text-sky-400' : ''}`} />
            {t('containers.checkUpdates')}
          </button>
          <button
            type="button"
            title={t('containers.tooltip.updateAll')}
            onClick={() => setShowUpdateAllModal(true)}
            disabled={bulkBusy}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" />
            {t('containers.updateAll')}
            {updatesAvailableCount > 0 && (
              <span className="rounded-full bg-emerald-400 px-1.5 py-px font-mono text-[10px] font-bold text-slate-950">
                {updatesAvailableCount}
              </span>
            )}
          </button>
          <button
            type="button"
            title={t('containers.tooltip.prune')}
            onClick={() => setShowPruneModal(true)}
            disabled={bulkBusy}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('containers.prune')}
          </button>
          <button
            type="button"
            title={t('containers.refreshWithStats')}
            onClick={() => loadContainers(true)}
            disabled={loading}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t('containers.refreshWithStats')}
          </button>
        </div>
      </div>
      </StickyPageHeader>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* User Compose Stacks & Containers */}
      {loading && containers.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70">
          <LoadingSpinner />
        </div>
      ) : (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="inline-flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-300">
            <span>
              {t('containers.section.user')} ({userContainers.length})
            </span>
            {updatesAvailableCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium normal-case tracking-normal text-emerald-300 ring-1 ring-emerald-500/35">
                <ArrowUpCircle className="h-3 w-3" />
                {t('containers.updates.countBadge', { count: updatesAvailableCount })}
              </span>
            )}
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />}
          </h3>
          <BulkActionBar
            count={selectedContainers.length}
            busy={bulkBusy}
            onClear={() => setSelectedIds(new Set())}
          >
            <button
              type="button"
              disabled={bulkBusy || selectedContainers.length === 0}
              title={t('containers.bulk.tooltip.start')}
              onClick={() => handleBulkContainerAction('start', selectedContainers)}
              className={bulkBtnClass(selectedContainers.length > 0, 'emerald')}
            >
              <Play className="h-3 w-3" />
              {t('containers.bulk.start')}
            </button>
            <button
              type="button"
              disabled={bulkBusy || selectedContainers.length === 0}
              title={t('containers.bulk.tooltip.stop')}
              onClick={() => handleBulkContainerAction('stop', selectedContainers)}
              className={bulkBtnClass(selectedContainers.length > 0, 'amber')}
            >
              <Square className="h-3 w-3" />
              {t('containers.bulk.stop')}
            </button>
            <button
              type="button"
              disabled={bulkBusy || selectedContainers.length === 0}
              title={t('containers.bulk.tooltip.restart')}
              onClick={() => handleBulkContainerAction('restart', selectedContainers)}
              className={bulkBtnClass(selectedContainers.length > 0, 'slate')}
            >
              <RotateCw className="h-3 w-3" />
              {t('containers.bulk.restart')}
            </button>
            <button
              type="button"
              disabled={bulkBusy || selectedContainers.length === 0}
              title={t('containers.bulk.tooltip.update')}
              onClick={() => setBulkConfirm({ action: 'update', targets: selectedContainers })}
              className={bulkBtnClass(selectedContainers.length > 0, 'sky')}
            >
              <ArrowUpCircle className="h-3 w-3" />
              {t('containers.bulk.update')}
            </button>
            <button
              type="button"
              disabled={bulkBusy || selectedContainers.length === 0}
              title={t('containers.bulk.tooltip.delete')}
              onClick={() => setBulkConfirm({ action: 'delete', targets: selectedContainers })}
              className={bulkBtnClass(selectedContainers.length > 0, 'rose')}
            >
              <Trash2 className="h-3 w-3" />
              {t('containers.bulk.delete')}
            </button>
          </BulkActionBar>
        </div>
        {userContainers.length > 0 ? (
          renderMobileCards(userContainers, false)
        ) : (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-6 text-center text-xs text-slate-500 lg:hidden">
            {t('containers.section.userEmpty')}
          </div>
        )}
        <div className="hidden overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/70 lg:block">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
              <tr>
                <th className="w-10 px-4 py-3">
                  <SelectAllCheckbox
                    checked={allVisibleSelected}
                    indeterminate={someVisibleSelected}
                    disabled={bulkBusy || userContainers.length === 0}
                    title={t('bulk.selectAll')}
                    ariaLabel={t('bulk.selectAll')}
                    onChange={toggleSelectAllContainers}
                  />
                </th>
                <th className="px-4 py-3">{t('containers.colContainer')}</th>
                <th className="px-4 py-3">{t('containers.colImage')}</th>
                <th className="px-4 py-3">{t('containers.colState')}</th>
                <th className="px-4 py-3">{t('containers.colCpuRam')}</th>
                <th className="px-4 py-3">{t('containers.colPorts')}</th>
                <th className="px-4 py-3 text-right">{t('containers.colActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {userContainers.length > 0 ? (
                renderRows(userContainers, false)
              ) : (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-xs text-slate-500">
                    {t('containers.section.userEmpty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* Protected StackyDeck System Containers */}
      {systemContainers.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-amber-300">
              <Shield className="h-3.5 w-3.5" />
              {t('containers.section.system')} ({systemContainers.length})
            </h3>
            <span className="text-[11px] text-slate-400">{t('containers.section.systemNote')}</span>
          </div>
          {renderMobileCards(systemContainers, true)}
          <div className="hidden overflow-x-auto rounded-xl border border-amber-500/20 bg-slate-900/60 lg:block">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
                <tr>
                  <th className="px-4 py-3">{t('containers.colContainer')}</th>
                  <th className="px-4 py-3">{t('containers.colImage')}</th>
                  <th className="px-4 py-3">{t('containers.colState')}</th>
                  <th className="px-4 py-3">{t('containers.colCpuRam')}</th>
                  <th className="px-4 py-3">{t('containers.colPorts')}</th>
                  <th className="px-4 py-3 text-right">{t('containers.colActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {renderRows(systemContainers, true)}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {updateTarget && (
        <UpdateContainerModal
          container={updateTarget}
          onConfirm={() => handleRunUpdateContainer(updateTarget)}
          onClose={() => setUpdateTarget(null)}
        />
      )}
      {showUpdateAllModal && (
        <UpdateAllModal
          includeStopped={includeStoppedStacks}
          onChangeIncludeStopped={setIncludeStoppedStacks}
          onConfirm={handleRunUpdateAll}
          onClose={() => setShowUpdateAllModal(false)}
        />
      )}
      {showPruneModal && (
        <PruneModal
          options={pruneOpts}
          onChange={setPruneOpts}
          onConfirm={handleRunPrune}
          onClose={() => setShowPruneModal(false)}
        />
      )}
      {bulkConfirm && (
        <BulkConfirmModal
          title={t(
            bulkConfirm.action === 'delete'
              ? 'containers.bulk.modal.deleteTitle'
              : 'containers.bulk.modal.updateTitle',
            { count: bulkConfirm.targets.length }
          )}
          description={t(
            bulkConfirm.action === 'delete'
              ? 'containers.bulk.modal.deleteDesc'
              : 'containers.bulk.modal.updateDesc',
            { count: bulkConfirm.targets.length }
          )}
          warning={
            bulkConfirm.action === 'delete' ? t('containers.bulk.modal.deleteWarn') : undefined
          }
          items={bulkConfirm.targets.map((c) => `${c.name} — ${c.image}`)}
          confirmLabel={t(
            bulkConfirm.action === 'delete'
              ? 'containers.bulk.modal.deleteConfirm'
              : 'containers.bulk.modal.updateConfirm',
            { count: bulkConfirm.targets.length }
          )}
          confirmVariant={bulkConfirm.action === 'delete' ? 'danger' : 'primary'}
          busy={bulkBusy}
          onConfirm={() => handleBulkContainerAction(bulkConfirm.action, bulkConfirm.targets)}
          onClose={() => setBulkConfirm(null)}
        />
      )}
      {execModal && <ExecutionOutputModal state={execModal} onClose={() => setExecModal(null)} />}
      {logsTarget && <LogsModal container={logsTarget} onClose={() => setLogsTarget(null)} />}
      {execTarget && <TerminalModal container={execTarget} onClose={() => setExecTarget(null)} />}
    </div>
  );
}

function UpdateContainerModal({
  container,
  onConfirm,
  onClose,
}: {
  container: ContainerInfo;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const isCompose = Boolean(container.stack && container.service);
  const preview = buildUpdateOneCommandPreview(container);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <ArrowUpCircle className="h-4 w-4 shrink-0 text-emerald-400" />
            <h3 className="truncate text-sm font-semibold text-white">
              {t('containers.updateOneModal.title', { name: container.name })}
            </h3>
          </div>
          <button
            type="button"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
            className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <p className="text-slate-300">
            {isCompose
              ? t('containers.updateOneModal.descCompose', {
                  service: container.service ?? '',
                  stack: container.stack ?? '',
                })
              : t('containers.updateOneModal.descStandalone', { name: container.name })}
          </p>

          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 font-mono text-[11px] text-slate-300">
            {container.image}
          </div>

          <div className="space-y-1">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
              {t('containers.updateAllModal.commandPreview')}
            </div>
            <div className="overflow-x-auto rounded-lg border border-slate-800 bg-black px-3 py-2 font-mono text-[11px] text-emerald-300">
              $ {preview}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
          <button
            type="button"
            title={t('containers.updateOneModal.tooltip.cancel')}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            title={t('containers.updateOneModal.tooltip.confirm')}
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
          >
            <ArrowUpCircle className="h-3.5 w-3.5" />
            {t('containers.updateOneModal.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}

function UpdateAllModal({
  includeStopped,
  onChangeIncludeStopped,
  onConfirm,
  onClose,
}: {
  includeStopped: boolean;
  onChangeIncludeStopped: (val: boolean) => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const preview = includeStopped
    ? t('containers.updateAllModal.commandAll')
    : t('containers.updateAllModal.commandRunning');

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Download className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-white">
              {t('containers.updateAllModal.title')}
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

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <p className="text-slate-300">{t('containers.updateAllModal.desc')}</p>

          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-amber-200">
            <Shield className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <span>{t('containers.updateAllModal.systemNote')}</span>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 hover:border-slate-700">
            <input
              type="checkbox"
              checked={includeStopped}
              onChange={(e) => onChangeIncludeStopped(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-sky-500 focus:ring-sky-500"
            />
            <div>
              <div className="font-medium text-white">
                {t('containers.updateAllModal.includeStopped')}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                {t('containers.updateAllModal.includeStoppedDesc')}
              </div>
            </div>
          </label>

          <div className="space-y-1">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
              {t('containers.updateAllModal.commandPreview')}
            </div>
            <div className="overflow-x-auto rounded-lg border border-slate-800 bg-black px-3 py-2 font-mono text-[11px] text-sky-300">
              $ {preview}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
          <button
            type="button"
            title={t('containers.updateAllModal.tooltip.cancel')}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            title={t('containers.updateAllModal.tooltip.confirm')}
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-500"
          >
            <Download className="h-3.5 w-3.5" />
            {t('containers.updateAllModal.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}

function PruneModal({
  options,
  onChange,
  onConfirm,
  onClose,
}: {
  options: PruneOptionsState;
  onChange: (next: PruneOptionsState) => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const preview = buildPruneCommandPreview(options);
  const canRun = Boolean(preview);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Trash2 className="h-4 w-4 text-amber-400" />
            <h3 className="text-sm font-semibold text-white">{t('containers.pruneModal.title')}</h3>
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

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5 text-xs">
          <p className="text-slate-300">{t('containers.pruneModal.desc')}</p>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 hover:border-slate-700">
            <input
              type="checkbox"
              checked={options.containers}
              onChange={(e) => onChange({ ...options, containers: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
            />
            <div>
              <div className="font-medium text-white">{t('containers.pruneModal.containers')}</div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                {t('containers.pruneModal.containersDesc')}
              </div>
            </div>
          </label>

          <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                checked={options.images}
                onChange={(e) => onChange({ ...options, images: e.target.checked })}
                className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
              />
              <div>
                <div className="font-medium text-white">{t('containers.pruneModal.images')}</div>
                <div className="mt-0.5 text-[11px] text-slate-400">
                  {t('containers.pruneModal.imagesDesc')}
                </div>
              </div>
            </label>
            {options.images && (
              <label className="ml-6 flex cursor-pointer items-start gap-2.5 rounded-md border border-slate-800/80 bg-slate-900/70 p-2.5">
                <input
                  type="checkbox"
                  checked={options.all_unused_images}
                  onChange={(e) => onChange({ ...options, all_unused_images: e.target.checked })}
                  className="mt-0.5 h-3.5 w-3.5 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
                />
                <div>
                  <div className="text-[11px] font-medium text-slate-200">
                    {t('containers.pruneModal.allUnusedImages')}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    {t('containers.pruneModal.allUnusedImagesDesc')}
                  </div>
                </div>
              </label>
            )}
          </div>

          <label
            className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 ${
              options.volumes
                ? 'border-rose-500/50 bg-rose-500/10'
                : 'border-slate-800 bg-slate-950/60 hover:border-rose-500/30'
            }`}
          >
            <input
              type="checkbox"
              checked={options.volumes}
              onChange={(e) => onChange({ ...options, volumes: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-rose-500 focus:ring-rose-500"
            />
            <div>
              <div className="inline-flex items-center gap-1.5 font-medium text-rose-300">
                <AlertTriangle className="h-3.5 w-3.5" />
                {t('containers.pruneModal.volumes')}
              </div>
              <div className="mt-0.5 text-[11px] text-rose-200/80">
                {t('containers.pruneModal.volumesDesc')}
              </div>
            </div>
          </label>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 hover:border-slate-700">
            <input
              type="checkbox"
              checked={options.networks}
              onChange={(e) => onChange({ ...options, networks: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
            />
            <div>
              <div className="font-medium text-white">{t('containers.pruneModal.networks')}</div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                {t('containers.pruneModal.networksDesc')}
              </div>
            </div>
          </label>

          {canRun ? (
            <div className="space-y-1">
              <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                {t('containers.pruneModal.commandPreview')}
              </div>
              <div className="overflow-x-auto rounded-lg border border-slate-800 bg-black px-3 py-2 font-mono text-[11px] text-amber-300">
                $ {preview}
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-[11px] text-rose-300">
              {t('containers.pruneModal.selectOneHint')}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
          <button
            type="button"
            title={t('containers.pruneModal.tooltip.cancel')}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={!canRun}
            title={t('containers.pruneModal.tooltip.confirm')}
            onClick={onConfirm}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-50 ${
              options.volumes ? 'bg-rose-600 hover:bg-rose-500' : 'bg-amber-600 hover:bg-amber-500'
            }`}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('containers.pruneModal.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}

function IconBtn({
  title,
  onClick,
  color,
  touch = false,
  disabled = false,
  extraClass,
  children,
}: {
  title: string;
  onClick: () => void;
  color: string;
  touch?: boolean;
  disabled?: boolean;
  extraClass?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`rounded-md bg-slate-800 transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50 ${
        touch ? 'p-2.5' : 'p-1.5'
      } ${extraClass ?? ''} ${color}`}
    >
      {children}
    </button>
  );
}

function LogsModal({ container, onClose }: { container: ContainerInfo; onClose: () => void }) {
  const { t } = useI18n();
  const [logs, setLogs] = useState('');
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logsUpdatedAt, setLogsUpdatedAt] = useState<number | null>(null);
  const [logsPaused, setLogsPaused] = useState(false);
  const [logsRefreshSecs, setLogsRefreshSecs] = useState(DEFAULT_STACK_LOGS_REFRESH_SECS);
  const logsFetchingRef = useRef(false);
  const logsContainerRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    apiRequest<AppSettings>('/api/settings')
      .then((s) => {
        setLogsRefreshSecs(normalizeLogsRefreshSecs(s.stack_logs_refresh_secs));
      })
      .catch(() => {
        // Keep default 10s interval when settings cannot be loaded
      });
  }, []);

  const fetchContainerLogs = async () => {
    if (logsFetchingRef.current) return;
    logsFetchingRef.current = true;
    setLogsLoading(true);
    const el = logsContainerRef.current;
    const wasNearBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    try {
      const res = await apiRequest<{ ok: boolean; logs: string; updated_at: number }>(
        `/api/containers/${encodeURIComponent(container.id)}/logs?tail=300`
      );
      setLogs((res.logs || '').slice(-80000));
      setLogsUpdatedAt(res.updated_at || Math.floor(Date.now() / 1000));
      setLogsError(null);
      if (wasNearBottom) {
        window.requestAnimationFrame(() => {
          endRef.current?.scrollIntoView({ behavior: 'auto' });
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
    fetchContainerLogs();
    if (logsPaused || logsRefreshSecs <= 0) return;

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchContainerLogs();
      }
    }, logsRefreshSecs * 1000);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchContainerLogs();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [container.id, logsPaused, logsRefreshSecs]);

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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-0 sm:p-4">
      <div className="flex h-[100dvh] w-full flex-col rounded-none border-0 border-slate-700 bg-slate-900 shadow-2xl sm:h-[82vh] sm:max-w-5xl sm:rounded-xl sm:border">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
          <span className="truncate font-mono text-sm font-semibold text-white">
            {t('containers.logsTitle', { name: container.name })}
          </span>
          <button
            type="button"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
            className="shrink-0 p-1 text-slate-400 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-950/70 px-4 py-2 text-xs">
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
            {updatedLabel && <span className="text-[11px] text-slate-400">{updatedLabel}</span>}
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
                  logsPaused ? t('stacks.logs.tooltip.resume') : t('stacks.logs.tooltip.pause')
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
              disabled={logsLoading}
              title={t('stacks.logs.tooltip.refreshNow')}
              onClick={fetchContainerLogs}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${logsLoading ? 'animate-spin' : ''}`} />
              {t('stacks.logs.refreshNow')}
            </button>
          </div>
        </div>

        {logsError && (
          <div className="shrink-0 border-b border-rose-500/30 bg-rose-500/10 px-4 py-2 text-xs text-rose-300">
            {logsError}
          </div>
        )}

        <div
          ref={logsContainerRef}
          className="pb-safe flex-1 overflow-auto bg-black p-3 font-mono text-xs text-slate-200 whitespace-pre-wrap sm:p-4"
        >
          {logs || (logsLoading ? t('containers.logsConnecting') : '')}
          <div ref={endRef} />
        </div>
      </div>
    </div>
  );
}

function TerminalModal({ container, onClose }: { container: ContainerInfo; onClose: () => void }) {
  const { t } = useI18n();
  const termContainerRef = useRef<HTMLDivElement>(null);
  const closedMsgRef = useRef(t('containers.terminalClosed'));
  closedMsgRef.current = t('containers.terminalClosed');

  useEffect(() => {
    if (!termContainerRef.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: window.innerWidth < 640 ? 12 : 13,
      fontFamily: 'JetBrains Mono, Fira Code, monospace',
      theme: {
        background: '#020617',
        foreground: '#e2e8f0',
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(termContainerRef.current);
    fitAddon.fit();

    const ws = new WebSocket(wsUrl(`/api/ws/containers/${container.id}/exec?shell=auto`));

    const sendResize = () => {
      fitAddon.fit();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    };

    ws.onopen = () => {
      sendResize();
      term.focus();
    };
    ws.onmessage = (ev) => {
      term.write(ev.data);
    };
    ws.onclose = () => {
      term.write(`\r\n\x1b[33m${closedMsgRef.current}\x1b[0m\r\n`);
    };

    const dataDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    });

    const vv = window.visualViewport;
    window.addEventListener('resize', sendResize);
    vv?.addEventListener('resize', sendResize);
    return () => {
      window.removeEventListener('resize', sendResize);
      vv?.removeEventListener('resize', sendResize);
      dataDisposable.dispose();
      ws.close();
      term.dispose();
    };
  }, [container.id]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-0 sm:p-4">
      <div className="flex h-[100dvh] w-full flex-col rounded-none border-0 border-slate-700 bg-slate-900 shadow-2xl sm:h-[82vh] sm:max-w-5xl sm:rounded-xl sm:border">
        <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <TerminalIcon className="h-4 w-4 shrink-0 text-sky-400" />
            <span className="truncate font-mono text-sm font-semibold text-white">
              {t('containers.terminalTitle', { name: container.name })}
            </span>
          </div>
          <button
            type="button"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
            className="shrink-0 p-1 text-slate-400 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div ref={termContainerRef} className="pb-safe flex-1 overflow-hidden bg-[#020617] p-2" />
      </div>
    </div>
  );
}
