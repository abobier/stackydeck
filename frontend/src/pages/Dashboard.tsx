import React, { useEffect, useState } from 'react';
import {
  Activity,
  Cpu,
  HardDrive,
  MemoryStick,
  Network,
  Server,
  Box,
  Clock,
  Shield,
  ShieldAlert,
  Flame,
  RefreshCw,
  X,
  Loader2,
  Package,
  Copy,
  Check,
  CheckCircle2,
  AlertTriangle,
  Globe,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { apiRequest, formatBps, formatBytes, formatUptime, wsUrl } from '../api';
import LoadingSpinner from '../components/LoadingSpinner';
import StickyPageHeader from '../components/StickyPageHeader';
import { getDateLocale, useI18n } from '../i18n';
import { useTheme } from '../theme';
import type {
  ContainerInfo,
  HostUpdatesResponse,
  MetricsPoint,
  MetricsSnapshot,
  SecurityStats,
} from '../types';

export default function Dashboard({ onOpenSecurity }: { onOpenSecurity?: () => void }) {
  const { locale, t } = useI18n();
  const { resolvedTheme } = useTheme();
  const isLight = resolvedTheme === 'light';
  const gridStroke = isLight ? '#e2e8f0' : '#1e293b';
  const tooltipStyle = {
    backgroundColor: isLight ? '#ffffff' : '#0f172a',
    borderColor: isLight ? '#cbd5e1' : '#334155',
    color: isLight ? '#0f172a' : '#f1f5f9',
    borderRadius: '0.5rem',
    fontSize: '12px',
  };
  const [activeTab, setActiveTab] = useState<'overview' | 'containers' | 'security' | 'updates'>('overview');
  const [live, setLive] = useState<MetricsSnapshot | null>(null);
  const [history, setHistory] = useState<MetricsPoint[]>([]);
  const [minutes, setMinutes] = useState(60);
  const [containers, setContainers] = useState<ContainerInfo[]>([]);
  const [loadingContainers, setLoadingContainers] = useState(true);
  const [security, setSecurity] = useState<SecurityStats | null>(null);
  const [loadingSecurity, setLoadingSecurity] = useState(true);
  const [refreshingSec, setRefreshingSec] = useState(false);
  const [mountHintDismissed, setMountHintDismissed] = useState(false);
  const [hostUpdates, setHostUpdates] = useState<HostUpdatesResponse | null>(null);
  const [loadingUpdates, setLoadingUpdates] = useState(true);
  const [refreshingUpdates, setRefreshingUpdates] = useState(false);
  const [updatesFilter, setUpdatesFilter] = useState('');
  const [securityOnly, setSecurityOnly] = useState(false);
  const [copiedUpdateCmd, setCopiedUpdateCmd] = useState(false);
  const [copiedIp, setCopiedIp] = useState(false);

  const loadHostUpdates = async (force = false) => {
    setRefreshingUpdates(true);
    try {
      const data = await apiRequest<HostUpdatesResponse>(
        `/api/system/host-updates${force ? '?force=true' : ''}`,
        { cache: 'no-store' }
      );
      setHostUpdates(data);
    } catch {
      // ignore optional host update errors
    } finally {
      setRefreshingUpdates(false);
      setLoadingUpdates(false);
    }
  };

  const loadSecurity = async (force = false) => {
    setRefreshingSec(true);
    try {
      const data = await apiRequest<SecurityStats>(
        `/api/security/stats${force ? '?force=true' : ''}`,
        { cache: 'no-store' }
      );
      setSecurity(data);
    } catch {
      // ignore optional host stats errors
    } finally {
      setRefreshingSec(false);
      setLoadingSecurity(false);
    }
  };

  const ranges = [
    { label: t('dashboard.range.15m'), minutes: 15 },
    { label: t('dashboard.range.1h'), minutes: 60 },
    { label: t('dashboard.range.6h'), minutes: 360 },
    { label: t('dashboard.range.24h'), minutes: 1440 },
    { label: t('dashboard.range.7d'), minutes: 10080 },
  ];

  useEffect(() => {
    apiRequest<MetricsSnapshot | null>('/api/metrics/current')
      .then((m) => m && setLive(m))
      .catch(() => {});

    apiRequest<ContainerInfo[]>('/api/containers?stats=true')
      .then(setContainers)
      .catch(() => {})
      .finally(() => setLoadingContainers(false));

    const ws = new WebSocket(wsUrl('/api/ws/metrics'));
    ws.onmessage = (ev) => {
      try {
        const snap: MetricsSnapshot = JSON.parse(ev.data);
        setLive(snap);
        setHistory((prev) => {
          const next = [
            ...prev,
            {
              ts: snap.ts,
              cpu_percent: snap.cpu_percent,
              mem_used_bytes: snap.mem_used_bytes,
              mem_total_bytes: snap.mem_total_bytes,
              swap_used_bytes: snap.swap_used_bytes,
              swap_total_bytes: snap.swap_total_bytes,
              disk_used_bytes: snap.disk_used_bytes,
              disk_total_bytes: snap.disk_total_bytes,
              net_rx_bps: snap.net_rx_bps,
              net_tx_bps: snap.net_tx_bps,
              load_1: snap.load_1,
            },
          ];
          return next.slice(-240);
        });
      } catch {
        // ignore malformed packets
      }
    };
    return () => ws.close();
  }, []);

  useEffect(() => {
    apiRequest<MetricsPoint[]>(`/api/metrics/history?minutes=${minutes}`)
      .then(setHistory)
      .catch(() => {});
  }, [minutes]);

  useEffect(() => {
    loadSecurity(false);
    loadHostUpdates(false);
    const interval = window.setInterval(() => {
      if (!document.hidden) {
        loadSecurity(false);
      }
    }, 60_000);
    return () => window.clearInterval(interval);
  }, []);

  const memPct =
    live && live.mem_total_bytes > 0
      ? Math.round((live.mem_used_bytes / live.mem_total_bytes) * 1000) / 10
      : 0;
  const swapPct =
    live && live.swap_total_bytes > 0
      ? Math.round((live.swap_used_bytes / live.swap_total_bytes) * 1000) / 10
      : 0;
  const diskPct =
    live && live.disk_total_bytes > 0
      ? Math.round((live.disk_used_bytes / live.disk_total_bytes) * 1000) / 10
      : 0;

  const dateLocale = getDateLocale(locale);
  const chartData = history.map((p) => {
    const d = new Date(p.ts * 1000);
    const label =
      minutes >= 1440
        ? d.toLocaleString(dateLocale, {
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
          })
        : d.toLocaleTimeString(dateLocale, {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          });
    const memPercent =
      p.mem_total_bytes > 0
        ? Math.round((p.mem_used_bytes / p.mem_total_bytes) * 1000) / 10
        : 0;
    return {
      time: label,
      cpu: p.cpu_percent,
      ram: memPercent,
      rxKb: Math.round((p.net_rx_bps / 1024) * 10) / 10,
      txKb: Math.round((p.net_tx_bps / 1024) * 10) / 10,
    };
  });

  const runningContainers = containers.filter((c) => c.state === 'running');
  const runningCount = runningContainers.length;
  const runningUser = runningContainers.filter((c) => !c.is_system);
  const runningSystem = runningContainers.filter((c) => c.is_system);

  return (
    <div className="space-y-6">
      <StickyPageHeader className="space-y-4">
      {/* Host banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 sm:gap-4 sm:p-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
            <Server className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="inline-flex items-center gap-2 text-lg font-semibold text-white">
                {!live && <Loader2 className="h-4 w-4 animate-spin text-sky-400" />}
                <span>{live?.host.hostname ?? t('dashboard.loading')}</span>
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-400">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                {t('dashboard.online')}
              </span>
            </div>
            <p className="text-xs text-slate-400">
              {live
                ? t('dashboard.hostMeta', {
                    os: live.host.os,
                    kernel: live.host.kernel,
                    cores: live.host.cpu_cores,
                  })
                : t('dashboard.connecting')}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300 sm:gap-3">
          {live?.host.ip && (
            <button
              type="button"
              title={copiedIp ? t('dashboard.ipCopied') : t('dashboard.tooltip.copyIp')}
              onClick={async () => {
                if (!live.host.ip) return;
                try {
                  await navigator.clipboard.writeText(live.host.ip);
                  setCopiedIp(true);
                  window.setTimeout(() => setCopiedIp(false), 1800);
                } catch {
                  // ignore clipboard errors
                }
              }}
              className="flex items-center gap-1.5 rounded-lg bg-slate-800/80 px-3 py-1.5 font-mono transition hover:bg-slate-700/80"
            >
              <Globe className="h-3.5 w-3.5 text-emerald-400" />
              <span>{t('dashboard.ip', { value: live.host.ip })}</span>
              {copiedIp ? (
                <Check className="h-3 w-3 text-emerald-400" />
              ) : (
                <Copy className="h-3 w-3 text-slate-400" />
              )}
            </button>
          )}
          <div className="flex items-center gap-1.5 rounded-lg bg-slate-800/80 px-3 py-1.5">
            <Clock className="h-3.5 w-3.5 text-sky-400" />
            <span>
              {t('dashboard.uptime', {
                value: live ? formatUptime(live.host.uptime_secs, locale) : '-',
              })}
            </span>
          </div>
          <div className="flex items-center gap-1.5 rounded-lg bg-slate-800/80 px-3 py-1.5">
            <Activity className="h-3.5 w-3.5 text-amber-400" />
            <span>
              {t('dashboard.load', {
                value: live ? `${live.load_1} / ${live.load_5} / ${live.load_15}` : '-',
              })}
            </span>
          </div>
          <div className="flex items-center gap-1.5 rounded-lg bg-slate-800/80 px-3 py-1.5">
            <Box className="h-3.5 w-3.5 text-violet-400" />
            <span>
              {t('dashboard.containersCount', {
                running: runningCount,
                total: containers.length,
              })}
            </span>
          </div>
        </div>
      </div>

      {/* Section tabs */}
      <div
        role="tablist"
        className="flex gap-1 overflow-x-auto border-b border-slate-800 no-scrollbar"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'overview'}
          title={t('dashboard.tabs.tooltip.overview')}
          onClick={() => setActiveTab('overview')}
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
            activeTab === 'overview'
              ? 'border-sky-400 text-sky-300'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <Activity className="h-3.5 w-3.5" />
          {t('dashboard.tabs.overview')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'containers'}
          title={t('dashboard.tabs.tooltip.containers')}
          onClick={() => setActiveTab('containers')}
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
            activeTab === 'containers'
              ? 'border-sky-400 text-sky-300'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <Box className="h-3.5 w-3.5" />
          {t('dashboard.tabs.containers')}
          <span className="rounded-full bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
            {runningCount}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'security'}
          title={t('dashboard.tabs.tooltip.security')}
          onClick={() => setActiveTab('security')}
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
            activeTab === 'security'
              ? 'border-sky-400 text-sky-300'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <ShieldAlert className="h-3.5 w-3.5" />
          {t('dashboard.tabs.security')}
          {security && security.fail2ban.currently_banned > 0 && (
            <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
              {security.fail2ban.currently_banned}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'updates'}
          title={t('dashboard.tabs.tooltip.updates')}
          onClick={() => {
            setActiveTab('updates');
            loadHostUpdates(false);
          }}
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
            activeTab === 'updates'
              ? 'border-sky-400 text-sky-300'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <Package className="h-3.5 w-3.5" />
          {t('dashboard.tabs.updates')}
          {hostUpdates?.available && hostUpdates.total_updates > 0 && (
            <span
              className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] ${
                hostUpdates.security_updates > 0
                  ? 'bg-rose-500/20 text-rose-300'
                  : 'bg-amber-500/20 text-amber-300'
              }`}
            >
              {hostUpdates.total_updates}
            </span>
          )}
        </button>
      </div>
      </StickyPageHeader>

      {/* Overview tab */}
      {activeTab === 'overview' && (
      <div className="space-y-6">
      {/* KPI Cards */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <MetricCard
          title={t('dashboard.kpi.cpu')}
          icon={<Cpu className="h-4 w-4 text-sky-400" />}
          value={`${live?.cpu_percent ?? 0} %`}
          sub={t('dashboard.kpi.cpuSub', {
            cores: live?.host.cpu_cores ?? '-',
            load: live?.load_1 ?? 0,
          })}
          percent={live?.cpu_percent ?? 0}
          barColor="bg-sky-500"
        />
        <MetricCard
          title={t('dashboard.kpi.ram')}
          icon={<MemoryStick className="h-4 w-4 text-violet-400" />}
          value={`${memPct} %`}
          sub={
            live
              ? t('dashboard.kpi.ramSub', {
                  used: formatBytes(live.mem_used_bytes, locale),
                  total: formatBytes(live.mem_total_bytes, locale),
                  swap: swapPct,
                })
              : '-'
          }
          percent={memPct}
          barColor="bg-violet-500"
        />
        <MetricCard
          title={t('dashboard.kpi.disk')}
          icon={<HardDrive className="h-4 w-4 text-amber-400" />}
          value={`${diskPct} %`}
          sub={
            live
              ? t('dashboard.kpi.diskSub', {
                  used: formatBytes(live.disk_used_bytes, locale),
                  total: formatBytes(live.disk_total_bytes, locale),
                })
              : '-'
          }
          percent={diskPct}
          barColor={diskPct > 85 ? 'bg-rose-500' : 'bg-amber-500'}
        />
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 sm:p-4">
          <div className="flex items-center justify-between text-xs text-slate-400 sm:text-sm">
            <span>{t('dashboard.kpi.network')}</span>
            <Network className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2.5 space-y-1 sm:mt-3 sm:space-y-1.5">
            <div className="flex items-baseline justify-between gap-1">
              <span className="text-[11px] text-slate-400 sm:text-xs">{t('dashboard.kpi.rx')}</span>
              <span className="font-mono text-sm font-semibold text-emerald-400 sm:text-base">
                {live ? formatBps(live.net_rx_bps, locale) : '-'}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-1">
              <span className="text-[11px] text-slate-400 sm:text-xs">{t('dashboard.kpi.tx')}</span>
              <span className="font-mono text-sm font-semibold text-cyan-400 sm:text-base">
                {live ? formatBps(live.net_tx_bps, locale) : '-'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Range selector */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
          {t('dashboard.history.title')}
        </h3>
        <div className="flex gap-1 overflow-x-auto rounded-lg border border-slate-800 bg-slate-900 p-1 no-scrollbar">
          {ranges.map((r) => (
            <button
              key={r.minutes}
              type="button"
              title={t('dashboard.tooltip.range', { range: r.label })}
              onClick={() => setMinutes(r.minutes)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                minutes === r.minutes
                  ? 'bg-sky-500/20 text-sky-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <h4 className="mb-3 text-sm font-medium text-slate-300">
            {t('dashboard.chart.cpuRam')}
          </h4>
          <div className="h-48 w-full sm:h-60">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData}>
                <defs>
                  <linearGradient id="cpuGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#38bdf8" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#38bdf8" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="ramGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#a78bfa" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#a78bfa" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} />
                <XAxis dataKey="time" stroke="#64748b" fontSize={11} minTickGap={30} />
                <YAxis stroke="#64748b" fontSize={11} domain={[0, 100]} unit="%" />
                <Tooltip contentStyle={tooltipStyle} />
                <Area
                  type="monotone"
                  dataKey="cpu"
                  name={t('dashboard.chart.cpuName')}
                  stroke="#38bdf8"
                  fill="url(#cpuGrad)"
                  strokeWidth={2}
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="ram"
                  name={t('dashboard.chart.ramName')}
                  stroke="#a78bfa"
                  fill="url(#ramGrad)"
                  strokeWidth={2}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <h4 className="mb-3 text-sm font-medium text-slate-300">
            {t('dashboard.chart.network')}
          </h4>
          <div className="h-48 w-full sm:h-60">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData}>
                <defs>
                  <linearGradient id="rxGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#34d399" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#34d399" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="txGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#22d3ee" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#22d3ee" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} />
                <XAxis dataKey="time" stroke="#64748b" fontSize={11} minTickGap={30} />
                <YAxis stroke="#64748b" fontSize={11} unit={t('dashboard.chart.rxUnit')} />
                <Tooltip contentStyle={tooltipStyle} />
                <Area
                  type="monotone"
                  dataKey="rxKb"
                  name={t('dashboard.chart.rxName')}
                  stroke="#34d399"
                  fill="url(#rxGrad)"
                  strokeWidth={2}
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="txKb"
                  name={t('dashboard.chart.txName')}
                  stroke="#22d3ee"
                  fill="url(#txGrad)"
                  strokeWidth={2}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
      </div>
      )}

      {/* Security tab (Fail2ban & Firewall) */}
      {activeTab === 'security' && (
      loadingSecurity && !security ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70">
          <LoadingSpinner />
        </div>
      ) : security && (security.fail2ban.available || security.firewall.available) ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-400">
              <ShieldAlert className="h-4 w-4 text-rose-400" />
              {t('dashboard.security.title')}
            </h3>
            <div className="flex items-center gap-2">
              {onOpenSecurity && (
                <button
                  type="button"
                  title={t('dashboard.security.tooltip.manage')}
                  onClick={onOpenSecurity}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 bg-violet-500/10 px-2.5 py-1 text-xs font-medium text-violet-300 hover:bg-violet-500/20"
                >
                  <Shield className="h-3.5 w-3.5" />
                  {t('dashboard.security.manageBtn')}
                </button>
              )}
              <button
                type="button"
                disabled={refreshingSec}
                onClick={() => loadSecurity(true)}
                title={t('dashboard.security.refresh')}
                aria-label={t('dashboard.security.refresh')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingSec ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          <div
            className={`grid grid-cols-1 gap-4 ${
              security.fail2ban.available && security.firewall.available ? 'lg:grid-cols-2' : ''
            }`}
          >
            {security.fail2ban.available && (
              <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="flex items-center gap-2 text-sm font-semibold text-white">
                    <ShieldAlert className="h-4 w-4 text-rose-400" />
                    {t('dashboard.security.f2b.title')}
                  </h4>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      security.fail2ban.running
                        ? 'bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {security.fail2ban.running
                      ? t('dashboard.security.active')
                      : t('dashboard.security.inactive')}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                    <div className="text-[11px] text-slate-400">
                      {t('dashboard.security.f2b.currentlyBanned')}
                    </div>
                    <div className="mt-1 font-mono text-lg font-bold text-rose-400">
                      {security.fail2ban.currently_banned}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                    <div className="text-[11px] text-slate-400">
                      {t('dashboard.security.f2b.bans24h')}
                    </div>
                    <div className="mt-1 font-mono text-lg font-bold text-amber-300">
                      {security.fail2ban.bans_24h}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                    <div className="text-[11px] text-slate-400">
                      {t('dashboard.security.f2b.failed24h')}
                    </div>
                    <div className="mt-1 font-mono text-lg font-bold text-sky-300">
                      {security.fail2ban.failed_24h}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                    <div className="text-[11px] text-slate-400">
                      {t('dashboard.security.f2b.totalBanned')}
                    </div>
                    <div className="mt-1 font-mono text-lg font-bold text-slate-200">
                      {security.fail2ban.total_banned}
                    </div>
                  </div>
                </div>

                {security.fail2ban.jails.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                      {t('dashboard.security.f2b.jails')}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {security.fail2ban.jails.map((j) => (
                        <span
                          key={j.name}
                          className="inline-flex items-center gap-1.5 rounded-md border border-slate-800 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-200"
                        >
                          <span>{j.name}</span>
                          <span className="text-rose-400">{j.currently_banned}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                    {t('dashboard.security.f2b.recentBans')}
                  </div>
                  {security.fail2ban.recent_bans.length === 0 ? (
                    <p className="text-xs text-slate-500">{t('dashboard.security.f2b.noRecent')}</p>
                  ) : (
                    <div className="divide-y divide-slate-800/70 rounded-lg border border-slate-800 bg-slate-950/50 text-xs">
                      {security.fail2ban.recent_bans.slice(0, 6).map((ev, idx) => (
                        <div
                          key={`${ev.ip}-${ev.ts}-${idx}`}
                          className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
                        >
                          <div className="flex items-center gap-2 font-mono">
                            <span className="text-rose-300">{ev.ip}</span>
                            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                              {ev.jail}
                            </span>
                          </div>
                          <span className="font-mono text-[10px] text-slate-500">{ev.ts}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {security.firewall.available && (
              <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="flex items-center gap-2 text-sm font-semibold text-white">
                    <Flame className="h-4 w-4 text-amber-400" />
                    {t('dashboard.security.fw.title')}
                  </h4>
                  <div className="flex items-center gap-1.5">
                    {security.firewall.log_level && (
                      <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
                        {t('dashboard.security.fw.logLevel', {
                          level: security.firewall.log_level,
                        })}
                      </span>
                    )}
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        security.firewall.enabled
                          ? 'bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30'
                          : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      {security.firewall.enabled
                        ? t('dashboard.security.active')
                        : t('dashboard.security.inactive')}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                    <div className="text-[11px] text-slate-400">
                      {t('dashboard.security.fw.rulesCount')}
                    </div>
                    <div className="mt-1 font-mono text-lg font-bold text-emerald-400">
                      {security.firewall.rules_count}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                    <div className="text-[11px] text-slate-400">
                      {t('dashboard.security.fw.blocked24h')}
                    </div>
                    <div className="mt-1 font-mono text-lg font-bold text-amber-300">
                      {security.firewall.logs_available ? security.firewall.blocked_24h : '—'}
                    </div>
                  </div>
                </div>

                {(() => {
                  const defaultPolicies = security.firewall.default_policies ?? {
                    incoming: 'DENY',
                    outgoing: 'ALLOW',
                    routed: 'DENY',
                  };
                  const policyEntries = [
                    {
                      key: 'in',
                      dirCode: 'IN',
                      label: t('dashboard.security.fw.dirIn'),
                      desc: t('dashboard.security.fw.defaultInDesc'),
                      action: defaultPolicies.incoming,
                    },
                    {
                      key: 'out',
                      dirCode: 'OUT',
                      label: t('dashboard.security.fw.dirOut'),
                      desc: t('dashboard.security.fw.defaultOutDesc'),
                      action: defaultPolicies.outgoing,
                    },
                    {
                      key: 'routed',
                      dirCode: 'ROUTED',
                      label: t('dashboard.security.fw.dirRouted'),
                      desc: t('dashboard.security.fw.defaultRoutedDesc'),
                      action: defaultPolicies.routed,
                    },
                  ];
                  const defaultBlockingEntries = policyEntries.filter(
                    (p) => p.action === 'DENY' || p.action === 'REJECT'
                  );
                  const blockingRules = security.firewall.rules.filter((r) => r.action !== 'ALLOW');
                  const allowedRules = security.firewall.rules.filter((r) => r.action === 'ALLOW');
                  const totalBlocking = blockingRules.length + defaultBlockingEntries.length;

                  return (
                    <div className="space-y-3">
                      {/* Default policies strip */}
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                          {t('dashboard.security.fw.defaultPolicies')}
                        </div>
                        <div className="grid grid-cols-3 gap-1.5">
                          {policyEntries.map((p) => {
                            const isBlock = p.action === 'DENY' || p.action === 'REJECT';
                            return (
                              <div
                                key={p.key}
                                className={`flex flex-col items-start gap-0.5 rounded-lg border px-2 py-1.5 text-[10px] ${
                                  isBlock
                                    ? 'border-rose-500/30 bg-rose-500/10'
                                    : 'border-emerald-500/25 bg-emerald-500/5'
                                }`}
                              >
                                <span className="text-slate-400">{p.label}</span>
                                <span
                                  className={`font-mono font-semibold ${
                                    isBlock ? 'text-rose-400' : 'text-emerald-400'
                                  }`}
                                >
                                  {p.action}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {/* Blocking rules (default + explicit DENY / REJECT / LIMIT) */}
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-medium uppercase tracking-wide text-rose-300">
                          {t('dashboard.security.fw.blockingRules')} ({totalBlocking})
                        </div>
                        {totalBlocking === 0 ? (
                          <p className="text-xs text-slate-500">
                            {t('dashboard.security.fw.noBlockingRules')}
                          </p>
                        ) : (
                          <div className="space-y-1">
                            {defaultBlockingEntries.map((p) => (
                              <div
                                key={`default-${p.key}`}
                                className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px]"
                              >
                                <div className="flex flex-wrap items-center gap-1.5 font-mono">
                                  <span className="font-semibold text-rose-400">{p.action}</span>
                                  <span className="rounded bg-slate-900/70 px-1.5 py-0.5 text-[10px] text-slate-300">
                                    {p.dirCode}
                                  </span>
                                  <span className="text-slate-200">{p.desc}</span>
                                </div>
                                <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-medium text-rose-300">
                                  {t('dashboard.security.fw.defaultBadge')}
                                </span>
                              </div>
                            ))}
                            {blockingRules.map((r, idx) => {
                              const isLimit = r.action === 'LIMIT';
                              return (
                                <div
                                  key={`block-${r.action}-${r.proto}-${r.port}-${r.source}-${idx}`}
                                  className={`flex flex-wrap items-center justify-between gap-1.5 rounded-md border px-2.5 py-1.5 font-mono text-[10px] ${
                                    isLimit
                                      ? 'border-amber-500/30 bg-amber-500/10 text-amber-200'
                                      : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                                  }`}
                                >
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span
                                      className={`font-semibold ${
                                        isLimit ? 'text-amber-400' : 'text-rose-400'
                                      }`}
                                    >
                                      {r.action}
                                    </span>
                                    <span className="text-slate-200">
                                      {r.port === '*' ? '*' : `${r.port}/${r.proto}`}
                                    </span>
                                    {r.direction === 'out' && (
                                      <span className="rounded bg-slate-900/70 px-1 py-0.5 text-[9px] text-slate-300">
                                        OUT
                                      </span>
                                    )}
                                    {r.source !== 'Anywhere' && (
                                      <span className="text-slate-300">from {r.source}</span>
                                    )}
                                    {r.comment && (
                                      <span className="text-slate-400">· {r.comment}</span>
                                    )}
                                  </div>
                                  <span className="text-slate-400">
                                    {r.ipv4 && r.ipv6 ? 'v4/v6' : r.ipv6 ? 'v6' : 'v4'}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {/* Allowed rules */}
                      {allowedRules.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                            {t('dashboard.security.fw.allowedRules')} ({allowedRules.length})
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {allowedRules.map((r, idx) => (
                              <span
                                key={`allow-${r.proto}-${r.port}-${r.source}-${idx}`}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-slate-950 px-2 py-1 font-mono text-[10px] text-slate-200"
                              >
                                <span className="text-emerald-400">{r.action}</span>
                                <span>{r.port === '*' ? '*' : `${r.port}/${r.proto}`}</span>
                                {r.direction === 'out' && (
                                  <span className="text-slate-400">OUT</span>
                                )}
                                {r.source !== 'Anywhere' && (
                                  <span className="text-slate-300">from {r.source}</span>
                                )}
                                {r.comment && <span className="text-slate-400">· {r.comment}</span>}
                                <span className="text-slate-500">
                                  {r.ipv4 && r.ipv6 ? 'v4/v6' : r.ipv6 ? 'v6' : 'v4'}
                                </span>
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {!security.firewall.logs_available ? (
                  <p className="rounded-lg border border-slate-800 bg-slate-950/50 px-2.5 py-2 text-[11px] text-slate-400">
                    {t('dashboard.security.fw.noLogs')}
                  </p>
                ) : security.firewall.blocked_sample === 0 ? (
                  <p className="text-xs text-slate-500">{t('dashboard.security.fw.noBlocks')}</p>
                ) : (
                  <>
                    {(security.firewall.top_ports.length > 0 ||
                      security.firewall.top_ips.length > 0) && (
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {security.firewall.top_ports.length > 0 && (
                          <div className="space-y-1">
                            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                              {t('dashboard.security.fw.topPorts')}
                            </div>
                            <div className="flex flex-wrap gap-1">
                              {security.firewall.top_ports.map((p) => (
                                <span
                                  key={p.port}
                                  className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-200"
                                >
                                  <span>{p.port}</span>
                                  <span className="text-amber-300">{p.count}</span>
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                        {security.firewall.top_ips.length > 0 && (
                          <div className="space-y-1">
                            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                              {t('dashboard.security.fw.topIps')}
                            </div>
                            <div className="flex flex-wrap gap-1">
                              {security.firewall.top_ips.slice(0, 4).map((ip) => (
                                <span
                                  key={ip.ip}
                                  className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-200"
                                >
                                  <span className="text-rose-300">{ip.ip}</span>
                                  <span className="text-slate-400">{ip.count}</span>
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {security.firewall.recent_blocks.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                          {t('dashboard.security.fw.recentBlocks')}
                        </div>
                        <div className="divide-y divide-slate-800/70 rounded-lg border border-slate-800 bg-slate-950/50 text-xs">
                          {security.firewall.recent_blocks.slice(0, 5).map((b, idx) => (
                            <div
                              key={`${b.src_ip}-${b.dst_port}-${b.ts}-${idx}`}
                              className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
                            >
                              <div className="flex items-center gap-2 font-mono">
                                <span className="text-rose-300">{b.src_ip}</span>
                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-amber-300">
                                  {b.dst_port}/{b.proto}
                                </span>
                              </div>
                              <span className="font-mono text-[10px] text-slate-500">{b.ts}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        security &&
        !security.mounts_ready &&
        !mountHintDismissed ? (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/60 px-3.5 py-2.5 text-xs text-slate-400">
            <div className="flex items-center gap-2">
              <Shield className="h-4 w-4 shrink-0 text-sky-400" />
              <span>{t('dashboard.security.mountHint')}</span>
            </div>
            <button
              type="button"
              onClick={() => setMountHintDismissed(true)}
              title={t('common.close')}
              aria-label={t('common.close')}
              className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-slate-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2.5 rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-6 text-xs text-slate-400">
            <Shield className="h-4 w-4 shrink-0 text-slate-500" />
            <span>{t('dashboard.security.unavailable')}</span>
          </div>
        )
      )
      )}

      {/* Containers tab */}
      {activeTab === 'containers' && (
      <div className="space-y-6">
      {/* Active user containers snapshot */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <h4 className="mb-3 text-sm font-medium text-slate-300">
          {t('dashboard.activeContainers.userTitle')} ({runningUser.length})
        </h4>
        {loadingContainers && containers.length === 0 ? (
          <LoadingSpinner compact />
        ) : runningUser.length === 0 ? (
          <p className="text-sm text-slate-500">{t('dashboard.activeContainers.userEmpty')}</p>
        ) : (
          <>
            <div className="space-y-2 md:hidden">
              {runningUser.map((c) => (
                <div
                  key={c.id}
                  className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-medium text-white">{c.name}</div>
                      <div className="text-[11px] text-slate-400">{c.stack ?? '—'}</div>
                    </div>
                    <span className="shrink-0 text-[11px] text-emerald-400">{c.status}</span>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-3 font-mono text-[11px]">
                    <span className="text-sky-300">
                      {c.stats ? `${c.stats.cpu_percent} % CPU` : '— CPU'}
                    </span>
                    <span className="text-violet-300">
                      {c.stats
                        ? `${formatBytes(c.stats.mem_used_bytes, locale)} (${c.stats.mem_percent}%)`
                        : '— RAM'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
                  <tr>
                    <th className="py-2 pr-4">{t('dashboard.activeContainers.colContainer')}</th>
                    <th className="py-2 pr-4">{t('dashboard.activeContainers.colStack')}</th>
                    <th className="py-2 pr-4">{t('dashboard.activeContainers.colCpu')}</th>
                    <th className="py-2 pr-4">{t('dashboard.activeContainers.colRam')}</th>
                    <th className="py-2">{t('dashboard.activeContainers.colStatus')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {runningUser.map((c) => (
                    <tr key={c.id} className="text-slate-200">
                      <td className="py-2.5 pr-4 font-medium">{c.name}</td>
                      <td className="py-2.5 pr-4 text-xs text-slate-400">
                        {c.stack ?? '—'}
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-xs text-sky-300">
                        {c.stats ? `${c.stats.cpu_percent} %` : '—'}
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-xs text-violet-300">
                        {c.stats
                          ? `${formatBytes(c.stats.mem_used_bytes, locale)} (${c.stats.mem_percent}%)`
                          : '—'}
                      </td>
                      <td className="py-2.5 text-xs text-emerald-400">{c.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Protected StackyDeck system containers snapshot */}
      {runningSystem.length > 0 && (
        <div className="rounded-xl border border-amber-500/20 bg-slate-900/60 p-4">
          <h4 className="mb-3 inline-flex items-center gap-1.5 text-sm font-medium text-amber-300">
            <Shield className="h-4 w-4" />
            {t('dashboard.activeContainers.systemTitle')} ({runningSystem.length})
          </h4>
          <div className="space-y-2 md:hidden">
            {runningSystem.map((c) => (
              <div
                key={c.id}
                className="rounded-lg border border-amber-500/15 bg-slate-950/60 p-3 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-white">{c.name}</span>
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-amber-500/30">
                        <Shield className="h-2.5 w-2.5" />
                        {t('containers.protected')}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400">{c.stack ?? '—'}</div>
                  </div>
                  <span className="shrink-0 text-[11px] text-emerald-400">{c.status}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-3 font-mono text-[11px]">
                  <span className="text-sky-300">
                    {c.stats ? `${c.stats.cpu_percent} % CPU` : '— CPU'}
                  </span>
                  <span className="text-violet-300">
                    {c.stats
                      ? `${formatBytes(c.stats.mem_used_bytes, locale)} (${c.stats.mem_percent}%)`
                      : '— RAM'}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
                <tr>
                  <th className="py-2 pr-4">{t('dashboard.activeContainers.colContainer')}</th>
                  <th className="py-2 pr-4">{t('dashboard.activeContainers.colStack')}</th>
                  <th className="py-2 pr-4">{t('dashboard.activeContainers.colCpu')}</th>
                  <th className="py-2 pr-4">{t('dashboard.activeContainers.colRam')}</th>
                  <th className="py-2">{t('dashboard.activeContainers.colStatus')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {runningSystem.map((c) => (
                  <tr key={c.id} className="text-slate-200">
                    <td className="py-2.5 pr-4">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{c.name}</span>
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-amber-500/30">
                          <Shield className="h-2.5 w-2.5" />
                          {t('containers.protected')}
                        </span>
                      </div>
                    </td>
                    <td className="py-2.5 pr-4 text-xs text-slate-400">
                      {c.stack ?? '—'}
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-xs text-sky-300">
                      {c.stats ? `${c.stats.cpu_percent} %` : '—'}
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-xs text-violet-300">
                      {c.stats
                        ? `${formatBytes(c.stats.mem_used_bytes, locale)} (${c.stats.mem_percent}%)`
                        : '—'}
                    </td>
                    <td className="py-2.5 text-xs text-emerald-400">{c.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      </div>
      )}

      {/* System Updates tab */}
      {activeTab === 'updates' && (
        <div className="space-y-4">
          {loadingUpdates ? (
            <div className="rounded-xl border border-slate-800 bg-slate-900/70">
              <LoadingSpinner />
            </div>
          ) : hostUpdates ? (
            <>
              {/* Header & distro info */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Package className="h-4 w-4 text-sky-400" />
                    <h3 className="text-sm font-semibold text-white">
                      {t('dashboard.updates.title')}
                    </h3>
                    <span className="rounded-full bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                      {hostUpdates.distro.name}
                    </span>
                    {hostUpdates.distro.package_manager !== 'unknown' && (
                      <span className="rounded-full bg-sky-500/15 px-2 py-0.5 font-mono text-[11px] text-sky-300">
                        {hostUpdates.distro.package_manager}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-400">
                    {t('dashboard.updates.subtitle')}
                    {hostUpdates.cache_updated_at && (
                      <>
                        {' • '}
                        {t('dashboard.updates.cacheUpdated', {
                          date: new Date(hostUpdates.cache_updated_at * 1000).toLocaleString(
                            dateLocale
                          ),
                        })}
                      </>
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  title={t('dashboard.updates.tooltip.refresh')}
                  onClick={() => loadHostUpdates(true)}
                  disabled={refreshingUpdates}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${refreshingUpdates ? 'animate-spin' : ''}`} />
                  {t('dashboard.updates.refresh')}
                </button>
              </div>

              {/* KPI strip */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                  <div className="text-xs text-slate-400">{t('dashboard.updates.kpiAvailable')}</div>
                  <div className="mt-1 font-mono text-2xl font-bold text-white">
                    {hostUpdates.available ? hostUpdates.total_updates : '—'}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                  <div className="text-xs text-slate-400">{t('dashboard.updates.kpiSecurity')}</div>
                  <div
                    className={`mt-1 font-mono text-2xl font-bold ${
                      hostUpdates.security_updates > 0 ? 'text-rose-400' : 'text-emerald-400'
                    }`}
                  >
                    {hostUpdates.available ? hostUpdates.security_updates : '—'}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                  <div className="text-xs text-slate-400">{t('dashboard.updates.kpiStatus')}</div>
                  <div className="mt-1.5 flex items-center gap-2 text-sm font-semibold">
                    {!hostUpdates.available ? (
                      <span className="text-slate-400">—</span>
                    ) : hostUpdates.reboot_required ? (
                      <>
                        <AlertTriangle className="h-4 w-4 text-amber-400" />
                        <span className="text-amber-300">
                          {t('dashboard.updates.statusRebootRequired')}
                        </span>
                      </>
                    ) : hostUpdates.total_updates === 0 ? (
                      <>
                        <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                        <span className="text-emerald-300">
                          {t('dashboard.updates.statusUpToDate')}
                        </span>
                      </>
                    ) : (
                      <>
                        <Package className="h-4 w-4 text-amber-400" />
                        <span className="text-amber-300">
                          {t('dashboard.updates.statusUpdatesAvailable')}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {hostUpdates.reboot_required && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <span>{t('dashboard.updates.rebootHint')}</span>
                </div>
              )}

              {/* Recommended update command */}
              {hostUpdates.distro.update_command && (
                <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5">
                  <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                    {t('dashboard.updates.commandLabel')}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 bg-black px-3 py-2">
                    <code className="flex-1 overflow-x-auto font-mono text-xs text-emerald-300">
                      {hostUpdates.distro.update_command}
                    </code>
                    <button
                      type="button"
                      title={t('dashboard.updates.tooltip.copyCmd')}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(hostUpdates.distro.update_command);
                          setCopiedUpdateCmd(true);
                          window.setTimeout(() => setCopiedUpdateCmd(false), 1800);
                        } catch {
                          // ignore clipboard errors
                        }
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                    >
                      {copiedUpdateCmd ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" />
                          {t('dashboard.updates.copied')}
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          {t('dashboard.updates.copy')}
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}

              {hostUpdates.note && hostUpdates.available && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                  {hostUpdates.note}
                </div>
              )}

              {!hostUpdates.available ? (
                <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4 text-xs text-slate-300">
                  <h4 className="font-semibold text-white">
                    {t('dashboard.updates.unavailableTitle')}
                  </h4>
                  {hostUpdates.note && <p className="text-slate-400">{hostUpdates.note}</p>}
                  {hostUpdates.distro.family === 'debian' ? (
                    <div className="space-y-2">
                      <p className="text-slate-400">{t('dashboard.updates.aptSetupHint')}</p>
                      <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-black p-3 font-mono text-[11px] text-sky-300">
                        {`cd /opt/stackydeck && ./install.sh --update`}
                      </pre>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-slate-400">{t('dashboard.updates.snapshotSetupHint')}</p>
                      <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-black p-3 font-mono text-[11px] text-sky-300">
                        {hostUpdates.distro.family === 'rhel'
                          ? 'dnf -q check-update > /var/log/stackydeck-updates.txt 2>/dev/null || true'
                          : hostUpdates.distro.family === 'arch'
                            ? 'pacman -Qu > /var/log/stackydeck-updates.txt 2>/dev/null || true'
                            : hostUpdates.distro.family === 'suse'
                              ? 'zypper --non-interactive list-updates > /var/log/stackydeck-updates.txt 2>/dev/null || true'
                              : 'apk list --upgradable > /var/log/stackydeck-updates.txt 2>/dev/null || true'}
                      </pre>
                    </div>
                  )}
                </div>
              ) : hostUpdates.total_updates === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/5 px-4 py-10 text-center">
                  <CheckCircle2 className="h-8 w-8 text-emerald-400" />
                  <h4 className="text-sm font-semibold text-white">
                    {t('dashboard.updates.upToDateTitle')}
                  </h4>
                  <p className="text-xs text-slate-400">{t('dashboard.updates.upToDateDesc')}</p>
                </div>
              ) : (() => {
                const q = updatesFilter.trim().toLowerCase();
                const visiblePackages = hostUpdates.packages.filter((p) => {
                  if (securityOnly && !p.is_security) return false;
                  if (!q) return true;
                  return (
                    p.name.toLowerCase().includes(q) ||
                    (p.repository ?? '').toLowerCase().includes(q) ||
                    p.available_version.toLowerCase().includes(q)
                  );
                });
                return (
                  <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <input
                        value={updatesFilter}
                        onChange={(e) => setUpdatesFilter(e.target.value)}
                        placeholder={t('dashboard.updates.searchPlaceholder')}
                        className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none sm:max-w-xs"
                      />
                      <button
                        type="button"
                        title={t('dashboard.updates.tooltip.securityOnly')}
                        onClick={() => setSecurityOnly((prev) => !prev)}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                          securityOnly
                            ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                            : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
                        }`}
                      >
                        <Shield className="h-3.5 w-3.5" />
                        {t('dashboard.updates.securityOnly')} ({hostUpdates.security_updates})
                      </button>
                    </div>

                    {visiblePackages.length === 0 ? (
                      <div className="py-6 text-center text-xs text-slate-500">
                        {t('dashboard.updates.noMatches')}
                      </div>
                    ) : (
                      <>
                        {/* Mobile cards */}
                        <div className="space-y-2 md:hidden">
                          {visiblePackages.map((p) => (
                            <div
                              key={`${p.name}-${p.architecture ?? ''}`}
                              className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <span className="font-mono font-semibold text-white">{p.name}</span>
                                <span
                                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                    p.is_security
                                      ? 'bg-rose-500/15 text-rose-300 ring-1 ring-rose-500/30'
                                      : 'bg-slate-800 text-slate-300'
                                  }`}
                                >
                                  {p.is_security
                                    ? t('dashboard.updates.badgeSecurity')
                                    : t('dashboard.updates.badgeStandard')}
                                </span>
                              </div>
                              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px]">
                                <span className="text-slate-400">{p.current_version || '—'}</span>
                                <span className="text-slate-500">→</span>
                                <span className="text-emerald-400">{p.available_version}</span>
                              </div>
                              {p.repository && (
                                <div className="mt-1 text-[11px] text-slate-500">{p.repository}</div>
                              )}
                            </div>
                          ))}
                        </div>

                        {/* Desktop table */}
                        <div className="hidden overflow-x-auto md:block">
                          <table className="w-full text-left text-xs">
                            <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                              <tr>
                                <th className="py-2 pr-4">{t('dashboard.updates.colPackage')}</th>
                                <th className="py-2 pr-4">{t('dashboard.updates.colCurrent')}</th>
                                <th className="py-2 pr-4">{t('dashboard.updates.colAvailable')}</th>
                                <th className="py-2 pr-4">{t('dashboard.updates.colRepo')}</th>
                                <th className="py-2 text-right">{t('dashboard.updates.colType')}</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-800/70">
                              {visiblePackages.map((p) => (
                                <tr key={`${p.name}-${p.architecture ?? ''}`} className="hover:bg-slate-800/30">
                                  <td className="py-2 pr-4 font-mono font-medium text-white">
                                    {p.name}
                                    {p.architecture && (
                                      <span className="ml-1.5 text-[10px] font-normal text-slate-500">
                                        {p.architecture}
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-2 pr-4 font-mono text-slate-400">
                                    {p.current_version || '—'}
                                  </td>
                                  <td className="py-2 pr-4 font-mono text-emerald-400">
                                    {p.available_version}
                                  </td>
                                  <td className="py-2 pr-4 text-slate-400">
                                    {p.repository || '—'}
                                  </td>
                                  <td className="py-2 text-right">
                                    <span
                                      className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                        p.is_security
                                          ? 'bg-rose-500/15 text-rose-300 ring-1 ring-rose-500/30'
                                          : 'bg-slate-800 text-slate-300'
                                      }`}
                                    >
                                      {p.is_security
                                        ? t('dashboard.updates.badgeSecurity')
                                        : t('dashboard.updates.badgeStandard')}
                                    </span>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </>
                    )}

                    {hostUpdates.total_updates > hostUpdates.packages.length && (
                      <p className="text-[11px] text-slate-400">
                        {t('dashboard.updates.cappedNotice', {
                          shown: hostUpdates.packages.length,
                          total: hostUpdates.total_updates,
                        })}
                      </p>
                    )}
                  </div>
                );
              })()}
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}

function MetricCard({
  title,
  icon,
  value,
  sub,
  percent,
  barColor,
}: {
  title: string;
  icon: React.ReactNode;
  value: string;
  sub: string;
  percent: number;
  barColor: string;
}) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 sm:p-4">
      <div className="flex items-center justify-between text-xs text-slate-400 sm:text-sm">
        <span>{title}</span>
        {icon}
      </div>
      <div className="mt-2 font-mono text-xl font-bold text-white sm:text-2xl">{value}</div>
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
        <div
          className={`h-full rounded-full transition-all duration-500 ${barColor}`}
          style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
        />
      </div>
      <p className="mt-2 truncate text-xs text-slate-400">{sub}</p>
    </div>
  );
}
