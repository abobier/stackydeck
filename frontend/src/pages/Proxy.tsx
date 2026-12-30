import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Globe,
  Lock,
  LockOpen,
  Network,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  Pencil,
  Trash2,
  X,
  ExternalLink,
} from 'lucide-react';
import { apiRequest } from '../api';
import DomainMigrationModal from '../components/DomainMigrationModal';
import ExecutionOutputModal, {
  type ExecutionOutputState,
} from '../components/ExecutionOutputModal';
import LoadingSpinner from '../components/LoadingSpinner';
import { useI18n } from '../i18n';
import type { BaseDomainMigrationInfo, ContainerInfo, ProxyHost } from '../types';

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
  websockets: false,
  client_max_body_size: '50m',
  custom_nginx: '',
  enabled: true,
};

function sanitizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

const DB_KEYWORDS = [
  'postgres',
  'mariadb',
  'mysql',
  'redis',
  'valkey',
  'memcached',
  'mongo',
  'clickhouse',
  'rabbitmq',
  'elasticsearch',
];

function isLikelyDatabaseContainer(c: ContainerInfo): boolean {
  const hay = `${c.image} ${c.name}`.toLowerCase();
  return DB_KEYWORDS.some((kw) => hay.includes(kw));
}

function detectContainerPorts(c: ContainerInfo): { ports: number[]; recommended: number } {
  const uniquePorts = Array.from(
    new Set(
      c.ports
        .filter((p) => (p.proto || 'tcp').toLowerCase() === 'tcp' && p.private_port > 0)
        .map((p) => p.private_port)
    )
  ).sort((a, b) => a - b);

  const img = c.image.toLowerCase();
  if (img.includes('uptime-kuma')) return { ports: uniquePorts, recommended: 3001 };
  if (img.includes('n8n')) return { ports: uniquePorts, recommended: 5678 };
  if (img.includes('grafana')) return { ports: uniquePorts, recommended: 3000 };
  if (img.includes('portainer')) return { ports: uniquePorts, recommended: 9000 };
  if (img.includes('gitea')) return { ports: uniquePorts, recommended: 3000 };

  if (uniquePorts.length > 0) {
    const preferred =
      uniquePorts.find((p) => p === 80 || p === 8080 || p === 3000 || p === 3001) ??
      uniquePorts[0];
    return { ports: uniquePorts, recommended: preferred };
  }
  return { ports: [], recommended: 80 };
}

function isContainerLinkedToProxy(
  c: ContainerInfo,
  hosts: ProxyHost[],
  allContainers: ContainerInfo[]
): boolean {
  const cName = c.name.toLowerCase();
  const cService = c.service?.toLowerCase();
  const cStack = c.stack?.toLowerCase();
  const stackSize = cStack
    ? allContainers.filter((other) => other.stack?.toLowerCase() === cStack).length
    : 0;
  const publicPorts = new Set(
    c.ports.map((p) => p.public_port).filter((p): p is number => typeof p === 'number' && p > 0)
  );

  return hosts.some((h) => {
    const target = h.forward_host.trim().toLowerCase();
    if (target === cName) return true;
    if (cService && target === cService) return true;
    if (cStack && stackSize === 1 && target === cStack) return true;
    if (
      (target === 'host.docker.internal' || target === '127.0.0.1' || target === 'localhost') &&
      publicPorts.has(h.forward_port)
    ) {
      return true;
    }
    return false;
  });
}

function suggestContainerDomain(
  c: ContainerInfo,
  allContainers: ContainerInfo[],
  baseDomain?: string
): string {
  if (!baseDomain) return '';
  const cStack = c.stack?.toLowerCase();
  const stackSize = cStack
    ? allContainers.filter((other) => other.stack?.toLowerCase() === cStack).length
    : 0;
  const source = c.stack && stackSize === 1 ? c.stack : c.name;
  const slug = sanitizeSlug(source);
  return slug ? `${slug}.${baseDomain}` : '';
}

export default function Proxy({
  baseDomain,
  defaultEmail,
}: {
  baseDomain?: string;
  defaultEmail?: string;
}) {
  const { t } = useI18n();
  const [hosts, setHosts] = useState<ProxyHost[]>([]);
  const [containers, setContainers] = useState<ContainerInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [editing, setEditing] = useState<ProxyHost | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<HostForm>(EMPTY_FORM);

  const [sslTarget, setSslTarget] = useState<ProxyHost | null>(null);
  const [sslEmail, setSslEmail] = useState('');
  const [sslForce, setSslForce] = useState(true);
  const [execModal, setExecModal] = useState<ExecutionOutputState | null>(null);
  const [pendingMigrations, setPendingMigrations] = useState<BaseDomainMigrationInfo[]>([]);
  const [activeMigration, setActiveMigration] = useState<BaseDomainMigrationInfo | null>(null);
  const [newAdminUrl, setNewAdminUrl] = useState<string | null>(null);

  const [showUnproxied, setShowUnproxied] = useState(true);
  const [assistantTarget, setAssistantTarget] = useState<ContainerInfo | null>(null);
  const [assistantDomain, setAssistantDomain] = useState('');
  const [assistantPort, setAssistantPort] = useState('80');
  const [assistantAttachNet, setAssistantAttachNet] = useState(false);
  const [assistantWebsockets, setAssistantWebsockets] = useState(false);
  const [assistantIssueSsl, setAssistantIssueSsl] = useState(false);
  const [assistantSslEmail, setAssistantSslEmail] = useState('');
  const [assistantForceSsl, setAssistantForceSsl] = useState(true);
  const [assistantError, setAssistantError] = useState<string | null>(null);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [h, c, pm] = await Promise.all([
        apiRequest<ProxyHost[]>('/api/proxy/hosts'),
        apiRequest<ContainerInfo[]>('/api/containers?stats=false').catch(() => []),
        apiRequest<BaseDomainMigrationInfo[]>('/api/proxy/pending-migrations').catch(() => []),
      ]);
      setHosts(h);
      setContainers(c);
      setPendingMigrations(pm);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setLoading(false);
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
        setFeedback({ type: 'ok', text: t('proxy.updated') });
      } else {
        await apiRequest('/api/proxy/hosts', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setFeedback({ type: 'ok', text: t('proxy.created') });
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
    if (!window.confirm(t('proxy.confirmDelete', { domains: h.domains.join(', ') }))) return;
    setBusy(true);
    try {
      await apiRequest(`/api/proxy/hosts/${h.id}`, { method: 'DELETE' });
      setFeedback({ type: 'ok', text: t('proxy.deleted') });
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
    const targetId = sslTarget.id;
    const targetDomains = sslTarget.domains.join(', ');
    const email = sslEmail.trim();
    const force = sslForce;
    const command = `certbot certonly --webroot -w /var/www/certbot ${sslTarget.domains
      .map((d) => `-d ${d}`)
      .join(' ')}`;

    setSslTarget(null);
    setBusy(true);
    setFeedback(null);
    setExecModal({
      title: `${targetDomains} — ${t('proxy.ssl.title')}`,
      command,
      status: 'running',
      output: '',
      runningHint: t('proxy.ssl.runningHint'),
    });

    try {
      const res = await apiRequest<{ ok: boolean; output: string }>(
        `/api/proxy/hosts/${targetId}/ssl`,
        {
          method: 'POST',
          body: JSON.stringify({ email, force_ssl: force }),
        }
      );
      setExecModal({
        title: `${targetDomains} — ${t('proxy.ssl.title')}`,
        command,
        status: 'ok',
        output: res.output || t('proxy.ssl.activatedNoOutput'),
      });
      await loadAll();
    } catch (err: any) {
      setExecModal({
        title: `${targetDomains} — ${t('proxy.ssl.title')}`,
        command,
        status: 'err',
        output: err?.message || String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleReload = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ output: string }>('/api/proxy/reload', { method: 'POST' });
      setFeedback({ type: 'ok', text: res.output || t('proxy.reloaded') });
    } catch (e: any) {
      setFeedback({ type: 'err', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const handleRenewAll = async () => {
    const command = 'certbot renew --webroot -w /var/www/certbot';
    setBusy(true);
    setFeedback(null);
    setExecModal({
      title: t('proxy.renewBtn'),
      command,
      status: 'running',
      output: '',
      runningHint: t('proxy.ssl.runningHint'),
    });
    try {
      const res = await apiRequest<{ output: string }>('/api/proxy/renew', { method: 'POST' });
      setExecModal({
        title: t('proxy.renewBtn'),
        command,
        status: 'ok',
        output: res.output || t('proxy.renewed'),
      });
      await loadAll();
    } catch (e: any) {
      setExecModal({
        title: t('proxy.renewBtn'),
        command,
        status: 'err',
        output: e?.message || String(e),
      });
    } finally {
      setBusy(false);
    }
  };

  const openAssistant = (c: ContainerInfo) => {
    const { recommended } = detectContainerPorts(c);
    setAssistantTarget(c);
    setAssistantDomain(suggestContainerDomain(c, containers, baseDomain));
    setAssistantPort(String(recommended));
    setAssistantAttachNet(!c.networks.includes('stackydeck-net'));
    setAssistantWebsockets(false);
    setAssistantSslEmail(defaultEmail || '');
    setAssistantIssueSsl(Boolean(defaultEmail));
    setAssistantForceSsl(true);
    setAssistantError(null);
  };

  const handleAssistantSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assistantTarget) return;
    const domain = assistantDomain.trim().toLowerCase();
    const port = Number(assistantPort);
    setBusy(true);
    setAssistantError(null);
    setFeedback(null);
    try {
      const created = await apiRequest<ProxyHost>('/api/proxy/hosts', {
        method: 'POST',
        body: JSON.stringify({
          domains: [domain],
          scheme: 'http',
          forward_host: assistantTarget.name,
          forward_port: port,
          force_ssl: false,
          websockets: assistantWebsockets,
          client_max_body_size: '50m',
          custom_nginx: '',
          enabled: true,
          ssl_email: assistantIssueSsl ? assistantSslEmail.trim() : '',
          attach_container: assistantAttachNet ? assistantTarget.name : undefined,
        }),
      });

      if (assistantIssueSsl && assistantSslEmail.trim()) {
        const targetName = assistantTarget.name;
        const email = assistantSslEmail.trim();
        const command = `certbot certonly --webroot -w /var/www/certbot -d ${domain}`;
        setAssistantTarget(null);
        setExecModal({
          title: `${domain} — ${t('proxy.ssl.title')}`,
          command,
          status: 'running',
          output: '',
          runningHint: t('proxy.ssl.runningHint'),
        });
        try {
          const sslRes = await apiRequest<{ ok: boolean; output?: string }>(
            `/api/proxy/hosts/${created.id}/ssl`,
            {
              method: 'POST',
              body: JSON.stringify({
                email,
                force_ssl: assistantForceSsl,
              }),
            }
          );
          setExecModal({
            title: `${domain} — ${t('proxy.ssl.title')}`,
            command,
            status: 'ok',
            output: [
              t('proxy.assistant.createdWithSsl', {
                domain,
                target: targetName,
                port,
              }),
              sslRes.output,
            ]
              .filter(Boolean)
              .join('\n\n'),
          });
        } catch (sslErr: any) {
          setExecModal({
            title: `${domain} — ${t('proxy.ssl.title')}`,
            command,
            status: 'err',
            output: t('proxy.assistant.createdSslWarning', {
              domain,
              error: sslErr?.message || String(sslErr),
            }),
          });
        }
        await loadAll();
      } else {
        setFeedback({
          type: 'ok',
          text: t('proxy.assistant.created', {
            domain,
            target: assistantTarget.name,
            port,
          }),
        });
        setAssistantTarget(null);
        await loadAll();
      }
    } catch (err: any) {
      setAssistantError(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const unproxiedContainers = containers
    .filter((c) => !c.is_system && !isContainerLinkedToProxy(c, hosts, containers))
    .sort((a, b) => {
      const aDb = isLikelyDatabaseContainer(a) ? 1 : 0;
      const bDb = isLikelyDatabaseContainer(b) ? 1 : 0;
      if (aDb !== bDb) return aDb - bDb;
      const aRun = a.state === 'running' ? 0 : 1;
      const bRun = b.state === 'running' ? 0 : 1;
      if (aRun !== bRun) return aRun - bRun;
      return a.name.localeCompare(b.name);
    });

  const assistantPorts = assistantTarget ? detectContainerPorts(assistantTarget).ports : [];

  const userHosts = hosts.filter((h) => !h.is_protected);
  const protectedHosts = hosts.filter((h) => h.is_protected);

  const renderHostMobileCards = (list: ProxyHost[]) => (
    <div className="divide-y divide-slate-800/70 lg:hidden">
      {list.map((h) => {
        const proto = h.ssl_enabled && h.cert_exists ? 'https' : 'http';
        return (
          <div key={h.id} className="space-y-2.5 p-3.5 text-xs">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-wrap gap-1.5">
                {h.domains.map((d) => (
                  <a
                    key={d}
                    href={`${proto}://${d}`}
                    target="_blank"
                    rel="noreferrer"
                    title={`${proto}://${d}`}
                    className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-1 font-mono text-xs text-sky-300 hover:bg-slate-700"
                  >
                    <Globe className="h-3 w-3 shrink-0" />
                    <span className="truncate">{d}</span>
                    <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-60" />
                  </a>
                ))}
                {h.is_protected && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-amber-500/30">
                    <Shield className="h-2.5 w-2.5" />
                    {t('proxy.protectedBadge')}
                  </span>
                )}
              </div>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${
                  h.enabled
                    ? 'bg-emerald-500/15 text-emerald-400'
                    : 'bg-slate-800 text-slate-500'
                }`}
              >
                {h.enabled ? t('proxy.enabled') : t('proxy.disabled')}
              </span>
            </div>

            <div className="font-mono text-[11px] text-slate-300">
              {h.scheme}://{h.forward_host}:{h.forward_port}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {h.ssl_enabled && h.cert_exists ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-400">
                    <Lock className="h-3 w-3" />
                    Let&apos;s Encrypt {h.force_ssl ? t('proxy.forceHttps') : ''}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">
                    <LockOpen className="h-3 w-3" />
                    {t('proxy.httpOnly')}
                  </span>
                )}
                {h.websockets && (
                  <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
                    WS
                  </span>
                )}
              </div>

              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setSslTarget(h);
                    setSslEmail(h.ssl_email || '');
                    setSslForce(true);
                  }}
                  title={t('proxy.tooltipSsl')}
                  className="rounded-md bg-emerald-600/20 p-2 text-emerald-400 hover:bg-emerald-600/30"
                >
                  <Lock className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => openEdit(h)}
                  title={t('proxy.tooltipEdit')}
                  className="rounded-md bg-slate-800 p-2 text-slate-200 hover:bg-slate-700"
                >
                  <Pencil className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  disabled={h.is_protected}
                  onClick={h.is_protected ? undefined : () => handleDelete(h)}
                  title={h.is_protected ? t('proxy.protectedDelete') : t('proxy.tooltipDelete')}
                  className={`rounded-md bg-rose-600/20 p-2 text-rose-400 ${
                    h.is_protected ? 'cursor-not-allowed opacity-35' : 'hover:bg-rose-600/30'
                  }`}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );

  const renderHostTable = (list: ProxyHost[]) => (
    <div className="hidden overflow-x-auto lg:block">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
          <tr>
            <th className="px-4 py-3">{t('proxy.colDomains')}</th>
            <th className="px-4 py-3">{t('proxy.colDestination')}</th>
            <th className="px-4 py-3">{t('proxy.colSsl')}</th>
            <th className="px-4 py-3">{t('proxy.colStatus')}</th>
            <th className="px-4 py-3 text-right">{t('proxy.colActions')}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-800/70">
          {list.map((h) => {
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
                        title={`${proto}://${d}`}
                        className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-0.5 font-mono text-xs text-sky-300 hover:bg-slate-700"
                      >
                        <Globe className="h-3 w-3" />
                        {d}
                        <ExternalLink className="h-2.5 w-2.5 opacity-60" />
                      </a>
                    ))}
                    {h.is_protected && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-amber-500/30">
                        <Shield className="h-2.5 w-2.5" />
                        {t('proxy.protectedBadge')}
                      </span>
                    )}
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
                        Let&apos;s Encrypt {h.force_ssl ? t('proxy.forceHttps') : ''}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-300">
                        <LockOpen className="h-3 w-3" />
                        {t('proxy.httpOnly')}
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
                    {h.enabled ? t('proxy.enabled') : t('proxy.disabled')}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setSslTarget(h);
                        setSslEmail(h.ssl_email || '');
                        setSslForce(true);
                      }}
                      title={t('proxy.tooltipSsl')}
                      className="rounded-md bg-emerald-600/20 p-1.5 text-emerald-400 hover:bg-emerald-600/30"
                    >
                      <Lock className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => openEdit(h)}
                      title={t('proxy.tooltipEdit')}
                      className="rounded-md bg-slate-800 p-1.5 text-slate-200 hover:bg-slate-700"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={h.is_protected}
                      onClick={h.is_protected ? undefined : () => handleDelete(h)}
                      title={h.is_protected ? t('proxy.protectedDelete') : t('proxy.tooltipDelete')}
                      className={`rounded-md bg-rose-600/20 p-1.5 text-rose-400 ${
                        h.is_protected ? 'cursor-not-allowed opacity-35' : 'hover:bg-rose-600/30'
                      }`}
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
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
            <Globe className="h-5 w-5 text-sky-400" />
            {t('proxy.title')}
          </h2>
          <p className="text-xs text-slate-400">
            {t('proxy.subtitlePrefix')}{' '}
            <code className="text-sky-400">stackydeck-net</code> {t('proxy.subtitleSuffix')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            title={t('proxy.tooltip.reload')}
            onClick={handleReload}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('proxy.reloadBtn')}
          </button>
          <button
            type="button"
            disabled={busy}
            title={t('proxy.tooltip.renew')}
            onClick={handleRenewAll}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            {t('proxy.renewBtn')}
          </button>
          <button
            type="button"
            title={t('proxy.tooltip.newHost')}
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500"
          >
            <Plus className="h-3.5 w-3.5" />
            {t('proxy.newHostBtn')}
          </button>
        </div>
      </div>

      {newAdminUrl && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
          <span>{t('settings.domainMigration.openNewDeckUrl', { url: newAdminUrl })}</span>
          <a
            href={newAdminUrl}
            title={t('settings.domainMigration.tooltip.openNewDeckUrl', { url: newAdminUrl })}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1 font-semibold text-slate-950 hover:bg-emerald-400"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {newAdminUrl}
          </a>
        </div>
      )}

      {pendingMigrations.length > 0 && (
        <div className="space-y-2">
          {pendingMigrations.map((mig) => {
            const count = (mig.protected_pending?.length ?? 0) + mig.app_candidates.length;
            return (
              <div
                key={`${mig.old_base_domain}->${mig.new_base_domain}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-100"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div className="min-w-0">
                    <div className="font-semibold text-amber-300">
                      {t('settings.domainMigration.pendingBannerTitle', {
                        count,
                        old: mig.old_base_domain,
                      })}
                    </div>
                    <p className="mt-0.5 text-[11px] text-amber-100/80">
                      {t('settings.domainMigration.pendingBannerDesc', {
                        protectedCount: mig.protected_pending?.length ?? 0,
                        appCount: mig.app_candidates.length,
                        new: mig.new_base_domain,
                      })}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  title={t('settings.domainMigration.tooltip.openPending', {
                    old: mig.old_base_domain,
                    new: mig.new_base_domain,
                  })}
                  onClick={() => setActiveMigration(mig)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {t('settings.domainMigration.pendingBannerAction', {
                    new: mig.new_base_domain,
                  })}
                </button>
              </div>
            );
          })}
        </div>
      )}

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

      {unproxiedContainers.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/5">
          <button
            type="button"
            title={t('proxy.tooltip.toggleUnproxied')}
            onClick={() => setShowUnproxied((v) => !v)}
            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
          >
            <div>
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-200">
                <Sparkles className="h-4 w-4 text-amber-400" />
                <span>
                  {t('proxy.unproxied.title', { count: unproxiedContainers.length })}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-slate-400">
                {t('proxy.unproxied.subtitle')}
              </p>
            </div>
            {showUnproxied ? (
              <ChevronUp className="h-4 w-4 shrink-0 text-slate-400" />
            ) : (
              <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
            )}
          </button>

          {showUnproxied && (
            <div className="divide-y divide-slate-800/70 border-t border-amber-500/20">
              {unproxiedContainers.map((c) => {
                const running = c.state === 'running';
                const onProxyNet = c.networks.includes('stackydeck-net');
                const isDb = isLikelyDatabaseContainer(c);
                const { recommended } = detectContainerPorts(c);
                return (
                  <div
                    key={c.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs hover:bg-slate-800/30"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`h-2 w-2 rounded-full ${
                            running ? 'bg-emerald-400' : 'bg-slate-500'
                          }`}
                        />
                        <span className="font-medium text-white">{c.name}</span>
                        {c.stack && (
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                            {c.stack}
                          </span>
                        )}
                        {isDb && (
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                            {t('proxy.unproxied.dbBadge')}
                          </span>
                        )}
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                            onProxyNet
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-amber-500/15 text-amber-300'
                          }`}
                        >
                          <Network className="h-2.5 w-2.5" />
                          {onProxyNet ? t('proxy.unproxied.onNet') : t('proxy.unproxied.offNet')}
                        </span>
                        <span className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                          {t('proxy.unproxied.portHint', { port: recommended })}
                        </span>
                      </div>
                      <div className="truncate font-mono text-[11px] text-slate-500">{c.image}</div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      title={t('proxy.tooltip.configureAssistant')}
                      onClick={() => openAssistant(c)}
                      className="inline-flex w-full shrink-0 items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50 sm:w-auto sm:py-1.5"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {t('proxy.unproxied.configure')}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {loading && hosts.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70">
          <LoadingSpinner />
        </div>
      ) : (
        <div className="space-y-5">
          {/* Application proxy hosts */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">
              {t('proxy.section.user')} ({userHosts.length})
            </h3>
            <div className="rounded-xl border border-slate-800 bg-slate-900/70">
              {hosts.length === 0 ? (
                <div className="p-8 text-center text-sm text-slate-500">{t('proxy.empty')}</div>
              ) : userHosts.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  {t('proxy.section.userEmpty')}
                </div>
              ) : (
                <>
                  {renderHostMobileCards(userHosts)}
                  {renderHostTable(userHosts)}
                </>
              )}
            </div>
          </div>

          {/* Protected StackyDeck domains */}
          {protectedHosts.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-amber-300">
                  <Shield className="h-3.5 w-3.5" />
                  {t('proxy.section.protected')} ({protectedHosts.length})
                </h3>
                <span className="text-[11px] text-slate-400">
                  {t('proxy.section.protectedNote')}
                </span>
              </div>
              <div className="rounded-xl border border-amber-500/25 bg-slate-900/60">
                {renderHostMobileCards(protectedHosts)}
                {renderHostTable(protectedHosts)}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Create / Edit Proxy Host Modal */}
      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <form
            onSubmit={submitForm}
            className="flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <h3 className="text-base font-semibold text-white">
                {editing ? t('proxy.modal.editTitle') : t('proxy.modal.createTitle')}
              </h3>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setShowForm(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-5">
              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  {t('proxy.modal.domainsLabel')}
                </label>
                <input
                  required
                  value={form.domains}
                  onChange={(e) => setForm({ ...form, domains: e.target.value })}
                  placeholder={t('proxy.modal.domainsPlaceholder')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                <div className="sm:col-span-3">
                  <label className="mb-1 block text-xs text-slate-400">
                    {t('proxy.modal.scheme')}
                  </label>
                  <select
                    value={form.scheme}
                    onChange={(e) =>
                      setForm({ ...form, scheme: e.target.value as 'http' | 'https' })
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-sm text-white"
                  >
                    <option value="http">http</option>
                    <option value="https">https</option>
                  </select>
                </div>
                <div className="sm:col-span-6">
                  <label className="mb-1 block text-xs text-slate-400">
                    {t('proxy.modal.targetHost')}
                  </label>
                  <input
                    required
                    list="docker-containers-list"
                    value={form.forward_host}
                    onChange={(e) => setForm({ ...form, forward_host: e.target.value })}
                    placeholder={t('proxy.modal.targetHostPlaceholder')}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                  />
                  <datalist id="docker-containers-list">
                    <option value="stackydeck" />
                    <option value="host.docker.internal" />
                    {containers.map((c) => (
                      <option key={c.id} value={c.name} />
                    ))}
                  </datalist>
                </div>
                <div className="sm:col-span-3">
                  <label className="mb-1 block text-xs text-slate-400">
                    {t('proxy.modal.port')}
                  </label>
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

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs text-slate-400">
                    {t('proxy.modal.maxBodySize')}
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
                    {t('proxy.modal.websockets')}
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.enabled}
                      onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                    />
                    {t('proxy.modal.enabled')}
                  </label>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  {t('proxy.modal.customNginx')}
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

            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                title={t('common.cancel')}
                onClick={() => setShowForm(false)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                title={editing ? t('proxy.modal.saveReload') : t('proxy.modal.createReload')}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {editing ? t('proxy.modal.saveReload') : t('proxy.modal.createReload')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* SSL Issuance Modal */}
      {sslTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <form
            onSubmit={handleIssueSsl}
            className="flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                <Lock className="h-4 w-4 text-emerald-400" />
                {t('proxy.ssl.title')}
              </h3>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setSslTarget(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-5">
              <p className="text-xs text-slate-400">
                {t('proxy.ssl.domains')}{' '}
                <strong className="text-slate-200">{sslTarget.domains.join(', ')}</strong>
                <br />
                {t('proxy.ssl.dnsNote')}
              </p>
              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  {t('proxy.ssl.emailLabel')}
                </label>
                <input
                  required
                  type="email"
                  value={sslEmail}
                  onChange={(e) => setSslEmail(e.target.value)}
                  placeholder={t('proxy.ssl.emailPlaceholder')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={sslForce}
                  onChange={(e) => setSslForce(e.target.checked)}
                />
                {t('proxy.ssl.forceRedirect')}
              </label>
            </div>
            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                title={t('common.cancel')}
                onClick={() => setSslTarget(null)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                title={t('proxy.ssl.generateBtn')}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy ? t('proxy.ssl.generating') : t('proxy.ssl.generateBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Automatic Proxy & SSL Assistant Modal */}
      {assistantTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <form
            onSubmit={handleAssistantSubmit}
            className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <div>
                <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                  <Sparkles className="h-4 w-4 text-sky-400" />
                  {t('proxy.assistant.title')}
                </h3>
                <p className="mt-0.5 text-xs text-slate-400">
                  {t('proxy.assistant.subtitle', { name: assistantTarget.name })}
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setAssistantTarget(null)}
                className="text-slate-400 hover:text-white disabled:opacity-40"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs sm:p-5">
            {assistantError && (
              <div className="whitespace-pre-wrap rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                {assistantError}
              </div>
            )}
              <div>
                <label className="mb-1 block text-slate-300">
                  {t('proxy.assistant.domainLabel')}
                </label>
                <input
                  required
                  value={assistantDomain}
                  onChange={(e) => setAssistantDomain(e.target.value)}
                  placeholder={t('proxy.assistant.domainPlaceholder')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-12 gap-2">
                <div className="col-span-8">
                  <label className="mb-1 block text-slate-300">
                    {t('proxy.assistant.targetLabel')}
                  </label>
                  <input
                    disabled
                    value={assistantTarget.name}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono text-xs text-slate-300"
                  />
                </div>
                <div className="col-span-4">
                  <label className="mb-1 block text-slate-300">
                    {t('proxy.assistant.portLabel')}
                  </label>
                  <input
                    required
                    type="number"
                    min={1}
                    max={65535}
                    value={assistantPort}
                    onChange={(e) => setAssistantPort(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
              </div>

              {assistantPorts.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                  <span>{t('proxy.assistant.detectedPorts')}</span>
                  {assistantPorts.map((p) => (
                    <button
                      key={p}
                      type="button"
                      title={String(p)}
                      onClick={() => setAssistantPort(String(p))}
                      className={`rounded px-2 py-0.5 font-mono transition ${
                        String(p) === assistantPort
                          ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                          : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              )}

              <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                <label className="flex items-center gap-2 text-slate-200">
                  <input
                    type="checkbox"
                    checked={assistantAttachNet}
                    onChange={(e) => setAssistantAttachNet(e.target.checked)}
                  />
                  <Network className="h-3.5 w-3.5 text-sky-400" />
                  <span>{t('proxy.assistant.attachNet')}</span>
                </label>

                <label className="flex items-center gap-2 text-slate-200">
                  <input
                    type="checkbox"
                    checked={assistantWebsockets}
                    onChange={(e) => setAssistantWebsockets(e.target.checked)}
                  />
                  <span>{t('proxy.assistant.websockets')}</span>
                </label>

                <label className="flex items-center gap-2 text-emerald-200">
                  <input
                    type="checkbox"
                    checked={assistantIssueSsl}
                    onChange={(e) => setAssistantIssueSsl(e.target.checked)}
                  />
                  <Lock className="h-3.5 w-3.5 text-emerald-400" />
                  <span>{t('proxy.assistant.issueSsl')}</span>
                </label>

                {assistantIssueSsl && (
                  <div className="space-y-2 pl-6 pt-1">
                    <div>
                      <label className="mb-1 block text-[11px] text-slate-400">
                        {t('proxy.assistant.sslEmail')}
                      </label>
                      <input
                        required
                        type="email"
                        value={assistantSslEmail}
                        onChange={(e) => setAssistantSslEmail(e.target.value)}
                        placeholder={t('proxy.ssl.emailPlaceholder')}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
                      />
                    </div>
                    <label className="flex items-center gap-2 text-[11px] text-slate-300">
                      <input
                        type="checkbox"
                        checked={assistantForceSsl}
                        onChange={(e) => setAssistantForceSsl(e.target.checked)}
                      />
                      {t('proxy.assistant.forceSsl')}
                    </label>
                  </div>
                )}
              </div>
            </div>

            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                disabled={busy}
                title={t('common.cancel')}
                onClick={() => setAssistantTarget(null)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                title={
                  assistantIssueSsl ? t('proxy.assistant.submitSsl') : t('proxy.assistant.submit')
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                {busy
                  ? t('proxy.assistant.working')
                  : assistantIssueSsl
                    ? t('proxy.assistant.submitSsl')
                    : t('proxy.assistant.submit')}
              </button>
            </div>
          </form>
        </div>
      )}

      {activeMigration && (
        <DomainMigrationModal
          info={activeMigration}
          defaultIssueSsl={Boolean(defaultEmail)}
          onClose={() => setActiveMigration(null)}
          onExecChange={setExecModal}
          onCompleted={(adminUrl) => {
            if (adminUrl) setNewAdminUrl(adminUrl);
            let switchedHost = false;
            if (adminUrl) {
              try {
                switchedHost =
                  new URL(adminUrl).host.toLowerCase() !== window.location.host.toLowerCase();
              } catch {
                switchedHost = false;
              }
            }
            if (!switchedHost) {
              loadAll();
            }
          }}
        />
      )}

      {execModal && (
        <ExecutionOutputModal
          state={execModal}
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
