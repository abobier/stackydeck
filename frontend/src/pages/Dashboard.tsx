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
import type { ContainerInfo, MetricsPoint, MetricsSnapshot } from '../types';

const RANGES = [
  { label: '15 min', minutes: 15 },
  { label: '1 h', minutes: 60 },
  { label: '6 h', minutes: 360 },
  { label: '24 h', minutes: 1440 },
  { label: '7 j', minutes: 10080 },
];

export default function Dashboard() {
  const [live, setLive] = useState<MetricsSnapshot | null>(null);
  const [history, setHistory] = useState<MetricsPoint[]>([]);
  const [minutes, setMinutes] = useState(60);
  const [containers, setContainers] = useState<ContainerInfo[]>([]);

  useEffect(() => {
    apiRequest<MetricsSnapshot | null>('/api/metrics/current')
      .then((m) => m && setLive(m))
      .catch(() => {});

    apiRequest<ContainerInfo[]>('/api/containers?stats=true')
      .then(setContainers)
      .catch(() => {});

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

  const chartData = history.map((p) => {
    const d = new Date(p.ts * 1000);
    const label =
      minutes >= 1440
        ? d.toLocaleString('fr-BE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
        : d.toLocaleTimeString('fr-BE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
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

  const runningCount = containers.filter((c) => c.state === 'running').length;

  return (
    <div className="space-y-6">
      {/* Host banner */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
            <Server className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold text-white">
                {live?.host.hostname ?? 'Chargement...'}
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-400">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                En ligne
              </span>
            </div>
            <p className="text-xs text-slate-400">
              {live
                ? `${live.host.os} • Kernel ${live.host.kernel} • ${live.host.cpu_cores} vCores`
                : 'Connexion aux métriques...'}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
          <div className="flex items-center gap-1.5 rounded-lg bg-slate-800/80 px-3 py-1.5">
            <Clock className="h-3.5 w-3.5 text-sky-400" />
            <span>Uptime : {live ? formatUptime(live.host.uptime_secs) : '-'}</span>
          </div>
          <div className="flex items-center gap-1.5 rounded-lg bg-slate-800/80 px-3 py-1.5">
            <Activity className="h-3.5 w-3.5 text-amber-400" />
            <span>
              Load : {live ? `${live.load_1} / ${live.load_5} / ${live.load_15}` : '-'}
            </span>
          </div>
          <div className="flex items-center gap-1.5 rounded-lg bg-slate-800/80 px-3 py-1.5">
            <Box className="h-3.5 w-3.5 text-violet-400" />
            <span>
              Conteneurs : {runningCount} / {containers.length} actifs
            </span>
          </div>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          title="CPU"
          icon={<Cpu className="h-4 w-4 text-sky-400" />}
          value={`${live?.cpu_percent ?? 0} %`}
          sub={`${live?.host.cpu_cores ?? '-'} vCores • Load ${live?.load_1 ?? 0}`}
          percent={live?.cpu_percent ?? 0}
          barColor="bg-sky-500"
        />
        <MetricCard
          title="Mémoire RAM"
          icon={<MemoryStick className="h-4 w-4 text-violet-400" />}
          value={`${memPct} %`}
          sub={
            live
              ? `${formatBytes(live.mem_used_bytes)} / ${formatBytes(live.mem_total_bytes)} • Swap ${swapPct}%`
              : '-'
          }
          percent={memPct}
          barColor="bg-violet-500"
        />
        <MetricCard
          title="Disque NVMe"
          icon={<HardDrive className="h-4 w-4 text-amber-400" />}
          value={`${diskPct} %`}
          sub={
            live
              ? `${formatBytes(live.disk_used_bytes)} / ${formatBytes(live.disk_total_bytes)}`
              : '-'
          }
          percent={diskPct}
          barColor={diskPct > 85 ? 'bg-rose-500' : 'bg-amber-500'}
        />
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-sm text-slate-400">
            <span>Réseau temps réel</span>
            <Network className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-3 space-y-1.5">
            <div className="flex items-baseline justify-between">
              <span className="text-xs text-slate-400">Entrant (RX)</span>
              <span className="font-mono text-base font-semibold text-emerald-400">
                {live ? formatBps(live.net_rx_bps) : '-'}
              </span>
            </div>
            <div className="flex items-baseline justify-between">
              <span className="text-xs text-slate-400">Sortant (TX)</span>
              <span className="font-mono text-base font-semibold text-cyan-400">
                {live ? formatBps(live.net_tx_bps) : '-'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Range selector */}
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
          Historique des ressources
        </h3>
        <div className="flex gap-1 rounded-lg border border-slate-800 bg-slate-900 p-1">
          {RANGES.map((r) => (
            <button
              key={r.minutes}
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
          <h4 className="mb-3 text-sm font-medium text-slate-300">CPU & RAM (%)</h4>
          <div className="h-60 w-full">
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
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis dataKey="time" stroke="#64748b" fontSize={11} minTickGap={30} />
                <YAxis stroke="#64748b" fontSize={11} domain={[0, 100]} unit="%" />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0f172a',
                    borderColor: '#334155',
                    borderRadius: '0.5rem',
                    fontSize: '12px',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="cpu"
                  name="CPU %"
                  stroke="#38bdf8"
                  fill="url(#cpuGrad)"
                  strokeWidth={2}
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="ram"
                  name="RAM %"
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
          <h4 className="mb-3 text-sm font-medium text-slate-300">Trafic Réseau (Ko/s)</h4>
          <div className="h-60 w-full">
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
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis dataKey="time" stroke="#64748b" fontSize={11} minTickGap={30} />
                <YAxis stroke="#64748b" fontSize={11} unit=" Ko/s" />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0f172a',
                    borderColor: '#334155',
                    borderRadius: '0.5rem',
                    fontSize: '12px',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="rxKb"
                  name="Entrant (Ko/s)"
                  stroke="#34d399"
                  fill="url(#rxGrad)"
                  strokeWidth={2}
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="txKb"
                  name="Sortant (Ko/s)"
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

      {/* Active containers snapshot */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <h4 className="mb-3 text-sm font-medium text-slate-300">
          Consommation des conteneurs actifs
        </h4>
        {containers.filter((c) => c.state === 'running').length === 0 ? (
          <p className="text-sm text-slate-500">Aucun conteneur actif détecté.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
                <tr>
                  <th className="py-2 pr-4">Conteneur</th>
                  <th className="py-2 pr-4">Stack</th>
                  <th className="py-2 pr-4">CPU</th>
                  <th className="py-2 pr-4">RAM</th>
                  <th className="py-2">Statut</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {containers
                  .filter((c) => c.state === 'running')
                  .map((c) => (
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
                          ? `${formatBytes(c.stats.mem_used_bytes)} (${c.stats.mem_percent}%)`
                          : '—'}
                      </td>
                      <td className="py-2.5 text-xs text-emerald-400">{c.status}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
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
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
      <div className="flex items-center justify-between text-sm text-slate-400">
        <span>{title}</span>
        {icon}
      </div>
      <div className="mt-2 font-mono text-2xl font-bold text-white">{value}</div>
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
