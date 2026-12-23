import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Square,
  RotateCw,
  Trash2,
  Terminal as TerminalIcon,
  FileText,
  RefreshCw,
  Shield,
  X,
} from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { apiRequest, formatBytes, wsUrl } from '../api';
import { useI18n } from '../i18n';
import type { ContainerInfo } from '../types';

export default function Containers() {
  const { locale, t } = useI18n();
  const [containers, setContainers] = useState<ContainerInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string | null>(null);

  const [logsTarget, setLogsTarget] = useState<ContainerInfo | null>(null);
  const [execTarget, setExecTarget] = useState<ContainerInfo | null>(null);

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

  const filtered = containers.filter(
    (c) =>
      c.name.toLowerCase().includes(filter.toLowerCase()) ||
      c.image.toLowerCase().includes(filter.toLowerCase()) ||
      (c.stack ?? '').toLowerCase().includes(filter.toLowerCase())
  );

  const userContainers = filtered.filter((c) => !c.is_system);
  const systemContainers = filtered.filter((c) => c.is_system);

  const renderRows = (list: ContainerInfo[], isProtected: boolean) =>
    list.map((c) => {
      const running = c.state === 'running';
      return (
        <tr key={c.id} className="hover:bg-slate-800/40">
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
          <td className="max-w-[220px] truncate px-4 py-3 font-mono text-xs text-slate-300">
            {c.image}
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
      {list.map((c) => {
        const running = c.state === 'running';
        return (
          <div
            key={c.id}
            className={`rounded-xl border p-3.5 text-xs ${
              isProtected
                ? 'border-amber-500/20 bg-slate-900/60'
                : 'border-slate-800 bg-slate-900/70'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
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
                <div className="text-[11px] text-slate-500">
                  {c.short_id} {c.stack ? `• stack: ${c.stack}` : ''}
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
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t('containers.filterPlaceholder')}
          className="w-full rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none sm:max-w-sm"
        />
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

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* User Compose Stacks & Containers */}
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">
          {t('containers.section.user')} ({userContainers.length})
        </h3>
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
                  <td colSpan={6} className="px-4 py-6 text-center text-xs text-slate-500">
                    {t('containers.section.userEmpty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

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

      {logsTarget && <LogsModal container={logsTarget} onClose={() => setLogsTarget(null)} />}
      {execTarget && <TerminalModal container={execTarget} onClose={() => setExecTarget(null)} />}
    </div>
  );
}

function IconBtn({
  title,
  onClick,
  color,
  touch = false,
  children,
}: {
  title: string;
  onClick: () => void;
  color: string;
  touch?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      title={title}
      onClick={onClick}
      className={`rounded-md bg-slate-800 transition hover:bg-slate-700 ${
        touch ? 'p-2.5' : 'p-1.5'
      } ${color}`}
    >
      {children}
    </button>
  );
}

function LogsModal({ container, onClose }: { container: ContainerInfo; onClose: () => void }) {
  const { t } = useI18n();
  const [logs, setLogs] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const ws = new WebSocket(wsUrl(`/api/ws/containers/${container.id}/logs?tail=300`));
    ws.onmessage = (ev) => {
      setLogs((prev) => (prev + ev.data).slice(-80000));
    };
    return () => ws.close();
  }, [container.id]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-0 sm:p-4">
      <div className="flex h-[100dvh] w-full flex-col rounded-none border-0 border-slate-700 bg-slate-900 shadow-2xl sm:h-[82vh] sm:max-w-5xl sm:rounded-xl sm:border">
        <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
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
        <div className="pb-safe flex-1 overflow-auto bg-black p-3 font-mono text-xs text-slate-200 whitespace-pre-wrap sm:p-4">
          {logs || t('containers.logsConnecting')}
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
