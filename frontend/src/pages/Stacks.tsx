import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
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
} from 'lucide-react';
import { apiRequest, wsUrl } from '../api';
import { useI18n } from '../i18n';
import type { StackDetail, StackSummary } from '../types';
import NewStackModal, {
  type EditStackInitial,
  type NewStackMode,
  type ParsedWizardCompose,
} from '../components/NewStackModal';

export default function Stacks({ baseDomain }: { baseDomain?: string }) {
  const { t } = useI18n();
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [detail, setDetail] = useState<StackDetail | null>(null);
  const [composeYaml, setComposeYaml] = useState('');
  const [envContent, setEnvContent] = useState('');
  const [activeTab, setActiveTab] = useState<'compose' | 'env' | 'logs'>('compose');
  const [logs, setLogs] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [newModalMode, setNewModalMode] = useState<NewStackMode | null>(null);
  const [editWizardData, setEditWizardData] = useState<EditStackInitial | null>(null);
  const [parsingWizard, setParsingWizard] = useState(false);

  const logsEndRef = useRef<HTMLDivElement>(null);

  const loadStacks = async () => {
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
    <div className="space-y-4">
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
            <RefreshCw className="h-3.5 w-3.5" />
            {t('common.refresh')}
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

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left: Stack list */}
        <div className="space-y-3 lg:col-span-3">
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
              {stacks.map((s) => {
                const statusLabel = getStackStatusLabel(s.status, t);
                const dotColor =
                  s.status === 'running'
                    ? 'bg-emerald-400'
                    : s.status === 'partial'
                      ? 'bg-amber-400'
                      : s.status === 'stopped'
                        ? 'bg-rose-400'
                        : 'bg-slate-500';
                return (
                  <button
                    key={s.name}
                    type="button"
                    title={`${s.name} — ${statusLabel} (${s.running_containers}/${s.total_containers})`}
                    onClick={() => setSelectedName(s.name)}
                    className={`flex shrink-0 items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition lg:w-full lg:shrink lg:py-2.5 ${
                      selectedName === s.name
                        ? 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30'
                        : 'text-slate-300 hover:bg-slate-800/80'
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
                );
              })}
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
                <button
                  disabled={busy}
                  title={t('stacks.tooltip.up')}
                  onClick={() => handleAction('up')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  {t('stacks.action.up')}
                </button>
                <button
                  disabled={busy}
                  title={t('stacks.tooltip.update')}
                  onClick={() => handleAction('update')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  {t('stacks.action.update')}
                </button>
                <button
                  disabled={busy}
                  title={t('stacks.tooltip.restart')}
                  onClick={() => handleAction('restart')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  {t('stacks.action.restart')}
                </button>
                <button
                  disabled={busy}
                  title={t('stacks.tooltip.down')}
                  onClick={() => handleAction('down')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600/20 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-600/30 disabled:opacity-50"
                >
                  <Square className="h-3.5 w-3.5" />
                  {t('stacks.action.down')}
                </button>
                <button
                  disabled={busy}
                  title={t('stacks.tooltip.save')}
                  onClick={handleSave}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  {t('stacks.action.save')}
                </button>
                <button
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
            const parts = [
              deployed
                ? t('stacks.savedAndDeployed', { name: savedName })
                : t('stacks.saved'),
            ];
            if (output) {
              parts.push(output);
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
