import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Play,
  Square,
  RotateCw,
  Download,
  Save,
  Trash2,
  Plus,
  Layers,
  Wand2,
  Sparkles,
  Terminal,
  FileCode2,
  KeyRound,
} from 'lucide-react';
import { apiRequest, wsUrl } from '../api';
import { useI18n } from '../i18n';
import type { StackDetail, StackSummary } from '../types';
import NewStackModal, { type NewStackMode } from '../components/NewStackModal';

function extractServiceNames(yaml: string): string[] {
  const names: string[] = [];
  let inServices = false;
  for (const rawLine of yaml.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^services:\s*$/.test(rawLine)) {
      inServices = true;
      continue;
    }
    if (inServices) {
      if (!/^\s/.test(rawLine)) {
        break;
      }
      const match = rawLine.match(/^  ([a-zA-Z0-9_.-]+):\s*(?:#.*)?$/);
      if (match) names.push(match[1]);
    }
  }
  return names;
}

export default function Stacks({ baseDomain }: { baseDomain?: string }) {
  const { t } = useI18n();
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [detail, setDetail] = useState<StackDetail | null>(null);
  const [composeYaml, setComposeYaml] = useState('');
  const [envContent, setEnvContent] = useState('');
  const [activeTab, setActiveTab] = useState<'compose' | 'env' | 'logs'>('compose');
  const [yamlExpanded, setYamlExpanded] = useState(false);
  const [logs, setLogs] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [newModalMode, setNewModalMode] = useState<NewStackMode | null>(null);

  const logsEndRef = useRef<HTMLDivElement>(null);

  const loadStacks = async () => {
    try {
      const list = await apiRequest<StackSummary[]>('/api/stacks');
      setStacks(list);
      if (!selectedName && list.length > 0) {
        setSelectedName(list[0].name);
      }
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    }
  };

  const loadDetail = async (name: string) => {
    try {
      const d = await apiRequest<StackDetail>(`/api/stacks/${encodeURIComponent(name)}`);
      setDetail(d);
      setComposeYaml(d.compose_yaml);
      setEnvContent(d.env_content);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    }
  };

  useEffect(() => {
    loadStacks();
  }, []);

  useEffect(() => {
    if (selectedName) {
      setLogs('');
      setYamlExpanded(false);
      loadDetail(selectedName);
    } else {
      setDetail(null);
    }
  }, [selectedName]);

  useEffect(() => {
    if (activeTab !== 'logs' || !selectedName) return;
    setLogs('');
    const ws = new WebSocket(wsUrl(`/api/ws/stacks/${encodeURIComponent(selectedName)}/logs`));
    ws.onmessage = (ev) => {
      setLogs((prev) => (prev + ev.data).slice(-60000));
    };
    return () => ws.close();
  }, [activeTab, selectedName]);

  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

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

  const handleAction = async (action: 'up' | 'down' | 'restart' | 'update') => {
    if (!selectedName) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (action === 'up' || action === 'update') {
        await apiRequest(`/api/stacks/${encodeURIComponent(selectedName)}`, {
          method: 'PUT',
          body: JSON.stringify({ compose_yaml: composeYaml, env_content: envContent }),
        });
      }
      const res = await apiRequest<{ ok: boolean; output: string }>(
        `/api/stacks/${encodeURIComponent(selectedName)}/action`,
        {
          method: 'POST',
          body: JSON.stringify({ action }),
        }
      );
      setFeedback({
        type: 'ok',
        text: res.output || t('stacks.actionDone', { action }),
      });
      await loadStacks();
      await loadDetail(selectedName);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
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

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Left: Stack list & 3 quick creation entry points */}
      <div className="space-y-3 lg:col-span-3">
        <div className="flex gap-1.5">
          <button
            onClick={() => setNewModalMode('wizard')}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500"
          >
            <Plus className="h-4 w-4" />
            {t('stacks.newStack')}
          </button>
          <button
            onClick={() => setNewModalMode('yaml')}
            title={t('stacks.yamlTooltip')}
            className="flex items-center justify-center rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-2 text-sky-400 hover:bg-slate-700"
          >
            <FileCode2 className="h-4 w-4" />
          </button>
          <button
            onClick={() => setNewModalMode('docker-run')}
            title={t('stacks.convertTooltip')}
            className="flex items-center justify-center rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-2 text-amber-400 hover:bg-slate-700"
          >
            <Wand2 className="h-4 w-4" />
          </button>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-2">
          {stacks.length === 0 ? (
            <p className="p-4 text-center text-xs text-slate-500">
              {t('stacks.emptyListPrefix')}{' '}
              <code className="text-slate-400">/opt/stacks</code>.
              <br />
              {t('stacks.emptyListSuffix')}
            </p>
          ) : (
            <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5 lg:flex-col lg:gap-1 lg:overflow-x-visible lg:pb-0">
              {stacks.map((s) => (
                <button
                  key={s.name}
                  onClick={() => setSelectedName(s.name)}
                  className={`flex shrink-0 items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition lg:w-full lg:shrink lg:py-2.5 ${
                    selectedName === s.name
                      ? 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30'
                      : 'text-slate-300 hover:bg-slate-800/80'
                  }`}
                >
                  <div className="flex items-center gap-2 truncate">
                    <Layers className="h-4 w-4 shrink-0 text-slate-400" />
                    <span className="truncate font-medium">{s.name}</span>
                  </div>
                  <StatusPill
                    status={s.status}
                    running={s.running_containers}
                    total={s.total_containers}
                  />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right: Editor & Actions */}
      <div className="space-y-4 lg:col-span-9">
        {feedback && (
          <div
            className={`whitespace-pre-wrap rounded-xl border p-3 font-mono text-xs ${
              feedback.type === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
            }`}
          >
            {feedback.text}
          </div>
        )}

        {detail ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 p-4">
              <div>
                <h2 className="text-lg font-semibold text-white">{detail.name}</h2>
                <p className="text-xs text-slate-400">
                  /opt/stacks/{detail.name}/{detail.compose_file}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  disabled={busy}
                  onClick={() => handleAction('up')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  {t('stacks.action.up')}
                </button>
                <button
                  disabled={busy}
                  onClick={() => handleAction('update')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  {t('stacks.action.update')}
                </button>
                <button
                  disabled={busy}
                  onClick={() => handleAction('restart')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  {t('stacks.action.restart')}
                </button>
                <button
                  disabled={busy}
                  onClick={() => handleAction('down')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600/20 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-600/30 disabled:opacity-50"
                >
                  <Square className="h-3.5 w-3.5" />
                  {t('stacks.action.down')}
                </button>
                <button
                  disabled={busy}
                  onClick={handleSave}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  {t('stacks.action.save')}
                </button>
                <button
                  disabled={busy}
                  onClick={handleDelete}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600/20 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-600/30 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="flex gap-1 border-b border-slate-800 px-4 pt-2">
              <TabBtn
                active={activeTab === 'compose'}
                onClick={() => setActiveTab('compose')}
                icon={<FileCode2 className="h-3.5 w-3.5" />}
                label={detail.compose_file}
              />
              <TabBtn
                active={activeTab === 'env'}
                onClick={() => setActiveTab('env')}
                icon={<KeyRound className="h-3.5 w-3.5" />}
                label=".env"
              />
              <TabBtn
                active={activeTab === 'logs'}
                onClick={() => setActiveTab('logs')}
                icon={<Terminal className="h-3.5 w-3.5" />}
                label={t('stacks.tab.logs')}
              />
            </div>

            <div className="p-4">
              {activeTab === 'compose' && (() => {
                const lineCount = composeYaml ? composeYaml.split(/\r?\n/).length : 0;
                const services = extractServiceNames(composeYaml);
                return yamlExpanded ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-mono text-slate-400">
                        {detail.compose_file} •{' '}
                        {t('stacks.yaml.minimizedHint', { lines: lineCount })}
                      </span>
                      <button
                        type="button"
                        onClick={() => setYamlExpanded(false)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700"
                      >
                        <ChevronUp className="h-3.5 w-3.5" />
                        {t('stacks.yaml.hideFull')}
                      </button>
                    </div>
                    <textarea
                      value={composeYaml}
                      onChange={(e) => setComposeYaml(e.target.value)}
                      spellCheck={false}
                      rows={20}
                      className="w-full rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 focus:border-sky-500 focus:outline-none"
                    />
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/70 px-4 py-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                      <FileCode2 className="h-4 w-4 shrink-0 text-sky-400" />
                      <span className="font-mono font-medium text-slate-200">
                        {detail.compose_file}
                      </span>
                      <span className="text-slate-500">
                        • {t('stacks.yaml.minimizedHint', { lines: lineCount })}
                      </span>
                      {services.map((svc) => (
                        <span
                          key={svc}
                          className="rounded-full bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-emerald-300"
                        >
                          {svc}
                        </span>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={() => setYamlExpanded(true)}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                      {t('stacks.yaml.showFull')}
                    </button>
                  </div>
                );
              })()}
              {activeTab === 'env' && (
                <textarea
                  value={envContent}
                  onChange={(e) => setEnvContent(e.target.value)}
                  placeholder="KEY=value"
                  spellCheck={false}
                  rows={16}
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              )}
              {activeTab === 'logs' && (
                <div className="h-[55dvh] overflow-auto rounded-lg border border-slate-800 bg-black p-3 font-mono text-xs text-slate-200 whitespace-pre-wrap sm:h-[460px]">
                  {logs || t('stacks.waitingLogs')}
                  <div ref={logsEndRef} />
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-800 p-10 text-center">
            <p className="text-sm text-slate-400">{t('stacks.emptyStateTitle')}</p>
            <div className="flex flex-wrap justify-center gap-2">
              <button
                onClick={() => setNewModalMode('wizard')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-500"
              >
                <Sparkles className="h-3.5 w-3.5" />
                {t('stacks.emptyAction.wizard')}
              </button>
              <button
                onClick={() => setNewModalMode('yaml')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3.5 py-2 text-xs font-medium text-sky-300 hover:bg-sky-500/20"
              >
                <FileCode2 className="h-3.5 w-3.5" />
                {t('stacks.emptyAction.yaml')}
              </button>
              <button
                onClick={() => setNewModalMode('docker-run')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs font-medium text-amber-300 hover:bg-amber-500/20"
              >
                <Wand2 className="h-3.5 w-3.5" />
                {t('stacks.emptyAction.dockerRun')}
              </button>
            </div>
          </div>
        )}
      </div>

      {newModalMode && (
        <NewStackModal
          initialMode={newModalMode}
          baseDomain={baseDomain}
          onClose={() => setNewModalMode(null)}
          onCreated={async (createdName, deployed, proxyDomain, proxyWarning) => {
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
            setFeedback({
              type: 'ok',
              text: parts.join('\n'),
            });
          }}
        />
      )}
    </div>
  );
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
  const styles =
    status === 'running'
      ? 'bg-emerald-500/15 text-emerald-400'
      : status === 'partial'
        ? 'bg-amber-500/15 text-amber-400'
        : 'bg-slate-800 text-slate-400';
  return (
    <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${styles}`}>
      {running}/{total}
    </span>
  );
}

function TabBtn({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      onClick={onClick}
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
