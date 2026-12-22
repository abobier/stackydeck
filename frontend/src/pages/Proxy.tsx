import React, { useEffect, useState } from 'react';
import {
  Globe,
  Lock,
  LockOpen,
  Plus,
  RefreshCw,
  ShieldCheck,
  Pencil,
  Trash2,
  X,
  ExternalLink,
} from 'lucide-react';
import { apiRequest } from '../api';
import type { ContainerInfo, ProxyHost } from '../types';

interface HostForm {
  domains: string;
  scheme: 'http' | 'https';
  forward_host: string;
  forward_port: number;
  force_ssl: boolean;
  websockets: boolean;
  client_max_body_size: string;
  custom_nginx: string;
  enabled: boolean;
}

const EMPTY_FORM: HostForm = {
  domains: '',
  scheme: 'http',
  forward_host: '',
  forward_port: 80,
  force_ssl: true,
  websockets: true,
  client_max_body_size: '50m',
  custom_nginx: '',
  enabled: true,
};

export default function Proxy() {
  const [hosts, setHosts] = useState<ProxyHost[]>([]);
  const [containers, setContainers] = useState<ContainerInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [editing, setEditing] = useState<ProxyHost | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<HostForm>(EMPTY_FORM);

  const [sslTarget, setSslTarget] = useState<ProxyHost | null>(null);
  const [sslEmail, setSslEmail] = useState('');
  const [sslForce, setSslForce] = useState(true);

  const loadAll = async () => {
    try {
      const [h, c] = await Promise.all([
        apiRequest<ProxyHost[]>('/api/proxy/hosts'),
        apiRequest<ContainerInfo[]>('/api/containers?stats=false').catch(() => []),
      ]);
      setHosts(h);
      setContainers(c);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setShowForm(true);
  };

  const openEdit = (h: ProxyHost) => {
    setEditing(h);
    setForm({
      domains: h.domains.join(', '),
      scheme: h.scheme === 'https' ? 'https' : 'http',
      forward_host: h.forward_host,
      forward_port: h.forward_port,
      force_ssl: h.force_ssl,
      websockets: h.websockets,
      client_max_body_size: h.client_max_body_size,
      custom_nginx: h.custom_nginx,
      enabled: h.enabled,
    });
    setShowForm(true);
  };

  const submitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    const payload = {
      domains: form.domains
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
      scheme: form.scheme,
      forward_host: form.forward_host.trim(),
      forward_port: Number(form.forward_port),
      force_ssl: form.force_ssl,
      websockets: form.websockets,
      client_max_body_size: form.client_max_body_size.trim() || '50m',
      custom_nginx: form.custom_nginx,
      enabled: form.enabled,
    };
    try {
      if (editing) {
        await apiRequest(`/api/proxy/hosts/${editing.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setFeedback({ type: 'ok', text: 'Hôte mis à jour et Nginx rechargé.' });
      } else {
        await apiRequest('/api/proxy/hosts', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setFeedback({ type: 'ok', text: 'Hôte créé et Nginx rechargé.' });
      }
      setShowForm(false);
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (h: ProxyHost) => {
    if (!window.confirm(`Supprimer le proxy pour ${h.domains.join(', ')} ?`)) return;
    setBusy(true);
    try {
      await apiRequest(`/api/proxy/hosts/${h.id}`, { method: 'DELETE' });
      setFeedback({ type: 'ok', text: 'Hôte proxy supprimé.' });
      await loadAll();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleIssueSsl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sslTarget) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ ok: boolean; output: string }>(
        `/api/proxy/hosts/${sslTarget.id}/ssl`,
        {
          method: 'POST',
          body: JSON.stringify({ email: sslEmail.trim(), force_ssl: sslForce }),
        }
      );
      setSslTarget(null);
      setFeedback({
        type: 'ok',
        text: `Certificat Let's Encrypt activé !\n${res.output}`,
      });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleReload = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ output: string }>('/api/proxy/reload', { method: 'POST' });
      setFeedback({ type: 'ok', text: res.output || 'Nginx validé et rechargé.' });
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleRenewAll = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ output: string }>('/api/proxy/renew', { method: 'POST' });
      setFeedback({ type: 'ok', text: res.output || 'Renouvellement terminé.' });
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Nginx Reverse Proxy & SSL</h2>
          <p className="text-xs text-slate-400">
            Exposez vos conteneurs sur le réseau <code className="text-sky-400">vpsdeck-net</code> avec
            certificats Let's Encrypt automatiques.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            disabled={busy}
            onClick={handleReload}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Tester & Recharger Nginx
          </button>
          <button
            disabled={busy}
            onClick={handleRenewAll}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            Renouveler SSL
          </button>
          <button
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-medium text-white hover:bg-sky-500"
          >
            <Plus className="h-4 w-4" />
            Nouvel hôte proxy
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

      <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/70">
        {hosts.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Aucun hôte proxy configuré. Ajoutez votre premier domaine (ex : <code>app.mondomaine.be</code>).
          </div>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
              <tr>
                <th className="px-4 py-3">Domaines</th>
                <th className="px-4 py-3">Destination</th>
                <th className="px-4 py-3">SSL / Options</th>
                <th className="px-4 py-3">État</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {hosts.map((h) => {
                const proto = h.ssl_enabled && h.cert_exists ? 'https' : 'http';
                return (
                  <tr key={h.id} className="hover:bg-slate-800/40">
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1.5">
                        {h.domains.map((d) => (
                          <a
                            key={d}
                            href={`${proto}://${d}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-0.5 font-mono text-xs text-sky-300 hover:bg-slate-700"
                          >
                            <Globe className="h-3 w-3" />
                            {d}
                            <ExternalLink className="h-2.5 w-2.5 opacity-60" />
                          </a>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-300">
                      {h.scheme}://{h.forward_host}:{h.forward_port}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {h.ssl_enabled && h.cert_exists ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-400">
                            <Lock className="h-3 w-3" />
                            Let's Encrypt {h.force_ssl ? '(Force HTTPS)' : ''}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-300">
                            <LockOpen className="h-3 w-3" />
                            HTTP seul
                          </span>
                        )}
                        {h.websockets && (
                          <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                            WS
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs ${
                          h.enabled
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-slate-800 text-slate-500'
                        }`}
                      >
                        {h.enabled ? 'Actif' : 'Désactivé'}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1.5">
                        <button
                          onClick={() => {
                            setSslTarget(h);
                            setSslEmail(h.ssl_email || '');
                            setSslForce(true);
                          }}
                          title="Obtenir / Renouveler certificat SSL Let's Encrypt"
                          className="rounded-md bg-emerald-600/20 p-1.5 text-emerald-400 hover:bg-emerald-600/30"
                        >
                          <Lock className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => openEdit(h)}
                          title="Modifier"
                          className="rounded-md bg-slate-800 p-1.5 text-slate-200 hover:bg-slate-700"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => handleDelete(h)}
                          title="Supprimer"
                          className="rounded-md bg-rose-600/20 p-1.5 text-rose-400 hover:bg-rose-600/30"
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
        )}
      </div>

      {/* Create / Edit Proxy Host Modal */}
      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={submitForm}
            className="w-full max-w-xl rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">
                {editing ? 'Modifier l’hôte proxy' : 'Nouvel hôte proxy Nginx'}
              </h3>
              <button type="button" onClick={() => setShowForm(false)} className="text-slate-400 hover:text-white">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  Noms de domaine (séparés par une virgule ou un espace)
                </label>
                <input
                  required
                  value={form.domains}
                  onChange={(e) => setForm({ ...form, domains: e.target.value })}
                  placeholder="app.mondomaine.be, www.mondomaine.be"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-12 gap-2">
                <div className="col-span-3">
                  <label className="mb-1 block text-xs text-slate-400">Protocole</label>
                  <select
                    value={form.scheme}
                    onChange={(e) => setForm({ ...form, scheme: e.target.value as 'http' | 'https' })}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-sm text-white"
                  >
                    <option value="http">http</option>
                    <option value="https">https</option>
                  </select>
                </div>
                <div className="col-span-6">
                  <label className="mb-1 block text-xs text-slate-400">
                    Conteneur ou hôte cible
                  </label>
                  <input
                    required
                    list="docker-containers-list"
                    value={form.forward_host}
                    onChange={(e) => setForm({ ...form, forward_host: e.target.value })}
                    placeholder="nom-conteneur ou host.docker.internal"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                  />
                  <datalist id="docker-containers-list">
                    <option value="vpsdeck" />
                    <option value="host.docker.internal" />
                    {containers.map((c) => (
                      <option key={c.id} value={c.name} />
                    ))}
                  </datalist>
                </div>
                <div className="col-span-3">
                  <label className="mb-1 block text-xs text-slate-400">Port</label>
                  <input
                    required
                    type="number"
                    min={1}
                    max={65535}
                    value={form.forward_port}
                    onChange={(e) => setForm({ ...form, forward_port: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs text-slate-400">
                    Taille max upload (client_max_body_size)
                  </label>
                  <input
                    value={form.client_max_body_size}
                    onChange={(e) => setForm({ ...form, client_max_body_size: e.target.value })}
                    placeholder="50m"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  />
                </div>
                <div className="flex flex-col justify-end gap-2 pb-1 text-xs text-slate-300">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.websockets}
                      onChange={(e) => setForm({ ...form, websockets: e.target.checked })}
                    />
                    Support WebSockets
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.enabled}
                      onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                    />
                    Hôte actif
                  </label>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  Directives Nginx personnalisées (optionnel, validées par <code>nginx -t</code>)
                </label>
                <textarea
                  value={form.custom_nginx}
                  onChange={(e) => setForm({ ...form, custom_nginx: e.target.value })}
                  rows={3}
                  spellCheck={false}
                  placeholder="add_header X-Frame-Options SAMEORIGIN;"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 font-mono text-xs text-slate-100"
                />
              </div>
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowForm(false)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {editing ? 'Enregistrer & Recharger' : 'Créer & Recharger'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* SSL Issuance Modal */}
      {sslTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={handleIssueSsl}
            className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                <Lock className="h-4 w-4 text-emerald-400" />
                Certificat SSL Let's Encrypt
              </h3>
              <button type="button" onClick={() => setSslTarget(null)} className="text-slate-400 hover:text-white">
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="mb-3 text-xs text-slate-400">
              Domaines : <strong className="text-slate-200">{sslTarget.domains.join(', ')}</strong>
              <br />
              Assurez-vous que l'enregistrement DNS <code>A</code> pointe vers votre VPS.
            </p>
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Email Let's Encrypt</label>
                <input
                  required
                  type="email"
                  value={sslEmail}
                  onChange={(e) => setSslEmail(e.target.value)}
                  placeholder="vous@mondomaine.be"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={sslForce}
                  onChange={(e) => setSslForce(e.target.checked)}
                />
                Forcer la redirection HTTP → HTTPS (301)
              </label>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSslTarget(null)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300"
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy ? 'Génération en cours...' : 'Générer le certificat SSL'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
