import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Square,
  RotateCw,
  Download,
  Save,
  Trash2,
  Plus,
  Layers,
  Wand2,
  Terminal,
  FileCode2,
  KeyRound,
  X,
} from 'lucide-react';
import { apiRequest, wsUrl } from '../api';
import type { StackDetail, StackSummary } from '../types';

const DEFAULT_COMPOSE = `services:
  app:
    image: nginx:alpine
    restart: unless-stopped
    networks:
      - vpsdeck-net

networks:
  vpsdeck-net:
    external: true
`;

export default function Stacks() {
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [detail, setDetail] = useState<StackDetail | null>(null);
  const [composeYaml, setComposeYaml] = useState('');
  const [envContent, setEnvContent] = useState('');
  const [activeTab, setActiveTab] = useState<'compose' | 'env' | 'logs'>('compose');
  const [logs, setLogs] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Modals
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCompose, setNewCompose] = useState(DEFAULT_COMPOSE);
  const [newEnv, setNewEnv] = useState('');

  const [showConvert, setShowConvert] = useState(false);
  const [dockerRunInput, setDockerRunInput] = useState('');
  const [convertWarnings, setConvertWarnings] = useState<string[]>([]);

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
      setFeedback({ type: 'ok', text: 'Fichiers enregistrés.' });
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
      // Save before deploying/updating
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
        text: res.output || `Action "${action}" effectuée avec succès.`,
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
    if (!window.confirm(`Arrêter et supprimer définitivement la stack "${selectedName}" ?`)) return;
    setBusy(true);
    try {
      await apiRequest(`/api/stacks/${encodeURIComponent(selectedName)}`, { method: 'DELETE' });
      setSelectedName(null);
      setDetail(null);
      setFeedback({ type: 'ok', text: `Stack "${selectedName}" supprimée.` });
      await loadStacks();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async (deploy: boolean) => {
    if (!newName.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/stacks', {
        method: 'POST',
        body: JSON.stringify({
          name: newName.trim(),
          compose_yaml: newCompose,
          env_content: newEnv,
          deploy,
        }),
      });
      const created = newName.trim();
      setShowCreate(false);
      setNewName('');
      setNewCompose(DEFAULT_COMPOSE);
      setNewEnv('');
      await loadStacks();
      setSelectedName(created);
      setFeedback({
        type: 'ok',
        text: deploy ? `Stack "${created}" créée et déployée !` : `Stack "${created}" créée.`,
      });
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleConvertRun = async () => {
    setBusy(true);
    setConvertWarnings([]);
    try {
      const res = await apiRequest<{
        suggested_name: string;
        compose_yaml: string;
        warnings: string[];
      }>('/api/stacks/convert-run', {
        method: 'POST',
        body: JSON.stringify({ command: dockerRunInput }),
      });
      setNewName(res.suggested_name);
      setNewCompose(res.compose_yaml);
      setConvertWarnings(res.warnings);
      setShowConvert(false);
      setShowCreate(true);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Left: Stack list */}
      <div className="space-y-3 lg:col-span-3">
        <div className="flex gap-2">
          <button
            onClick={() => {
              setConvertWarnings([]);
              setShowCreate(true);
            }}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-sm font-medium text-white hover:bg-sky-500"
          >
            <Plus className="h-4 w-4" />
            Nouvelle stack
          </button>
          <button
            onClick={() => setShowConvert(true)}
            title="Convertir une commande docker run en compose.yaml"
            className="flex items-center justify-center rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-slate-200 hover:bg-slate-700"
          >
            <Wand2 className="h-4 w-4 text-amber-400" />
          </button>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-2">
          {stacks.length === 0 ? (
            <p className="p-4 text-center text-xs text-slate-500">
              Aucune stack dans <code className="text-slate-400">/opt/stacks</code>.
              <br />
              Créez votre première stack !
            </p>
          ) : (
            <div className="space-y-1">
              {stacks.map((s) => (
                <button
                  key={s.name}
                  onClick={() => setSelectedName(s.name)}
                  className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm transition ${
                    selectedName === s.name
                      ? 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30'
                      : 'text-slate-300 hover:bg-slate-800/80'
                  }`}
                >
                  <div className="flex items-center gap-2 truncate">
                    <Layers className="h-4 w-4 shrink-0 text-slate-400" />
                    <span className="truncate font-medium">{s.name}</span>
                  </div>
                  <StatusPill status={s.status} running={s.running_containers} total={s.total_containers} />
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
            {/* Header + Action toolbar */}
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
                  Déployer (Up)
                </button>
                <button
                  disabled={busy}
                  onClick={() => handleAction('update')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  Mettre à jour
                </button>
                <button
                  disabled={busy}
                  onClick={() => handleAction('restart')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  Redémarrer
                </button>
                <button
                  disabled={busy}
                  onClick={() => handleAction('down')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600/20 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-600/30 disabled:opacity-50"
                >
                  <Square className="h-3.5 w-3.5" />
                  Arrêter
                </button>
                <button
                  disabled={busy}
                  onClick={handleSave}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  Enregistrer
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

            {/* Tabs */}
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
                label="Logs en direct"
              />
            </div>

            {/* Body */}
            <div className="p-4">
              {activeTab === 'compose' && (
                <textarea
                  value={composeYaml}
                  onChange={(e) => setComposeYaml(e.target.value)}
                  spellCheck={false}
                  rows={20}
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              )}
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
                <div className="h-[460px] overflow-auto rounded-lg border border-slate-800 bg-black p-3 font-mono text-xs text-slate-200 whitespace-pre-wrap">
                  {logs || 'En attente des logs de la stack...'}
                  <div ref={logsEndRef} />
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="flex h-64 items-center justify-center rounded-xl border border-dashed border-slate-800 text-sm text-slate-500">
            Sélectionnez une stack à gauche ou créez-en une nouvelle.
          </div>
        )}
      </div>

      {/* Modal: Create Stack */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-2xl rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">Nouvelle stack Docker Compose</h3>
              <button onClick={() => setShowCreate(false)} className="text-slate-400 hover:text-white">
                <X className="h-5 w-5" />
              </button>
            </div>
            {convertWarnings.length > 0 && (
              <div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-300">
                {convertWarnings.join(' • ')}
              </div>
            )}
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Nom de la stack</label>
                <input
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="ex: uptime-kuma"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">compose.yaml</label>
                <textarea
                  value={newCompose}
                  onChange={(e) => setNewCompose(e.target.value)}
                  spellCheck={false}
                  rows={12}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">.env (optionnel)</label>
                <textarea
                  value={newEnv}
                  onChange={(e) => setNewEnv(e.target.value)}
                  spellCheck={false}
                  rows={3}
                  placeholder="TZ=Europe/Brussels"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                disabled={busy}
                onClick={() => handleCreate(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Enregistrer seulement
              </button>
              <button
                disabled={busy}
                onClick={() => handleCreate(true)}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500"
              >
                Créer & Déployer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Convert docker run */}
      {showConvert && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-xl rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                <Wand2 className="h-4 w-4 text-amber-400" />
                Convertir <code className="text-sky-400">docker run</code> en Compose
              </h3>
              <button onClick={() => setShowConvert(false)} className="text-slate-400 hover:text-white">
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="mb-3 text-xs text-slate-400">
              Collez une commande <code>docker run ...</code> (même sur plusieurs lignes avec <code>\</code>) :
            </p>
            <textarea
              value={dockerRunInput}
              onChange={(e) => setDockerRunInput(e.target.value)}
              spellCheck={false}
              rows={7}
              placeholder="docker run -d --name mon-app -p 127.0.0.1:8080:80 -v ./data:/data nginx:alpine"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setShowConvert(false)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                Annuler
              </button>
              <button
                disabled={busy || !dockerRunInput.trim()}
                onClick={handleConvertRun}
                className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
              >
                Convertir en YAML
              </button>
            </div>
          </div>
        </div>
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
