import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerUpRight,
  Eye,
  EyeOff,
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
import {
  BulkActionBar,
  BulkConfirmModal,
  SelectAllCheckbox,
  bulkBtnClass,
} from '../components/BulkActionBar';
import ExecutionOutputModal, {
  type ExecutionOutputState,
} from '../components/ExecutionOutputModal';
import LoadingSpinner from '../components/LoadingSpinner';
import StickyPageHeader from '../components/StickyPageHeader';
import { useI18n } from '../i18n';
import type {
  AutheliaAccess,
  AutheliaPolicy,
  AutheliaStatus,
  BaseDomainMigrationInfo,
  BulkProxyActionResponse,
  ContainerInfo,
  ProxyFail2banInfo,
  ProxyHost,
  RedirectHost,
} from '../types';

interface RedirectForm {
  domains: string;
  forward_scheme: 'https' | 'http' | '$scheme';
  forward_domain: string;
  http_code: number;
  preserve_path: boolean;
  force_ssl: boolean;
  custom_nginx: string;
  enabled: boolean;
}

const EMPTY_REDIRECT_FORM: RedirectForm = {
  domains: '',
  forward_scheme: 'https',
  forward_domain: '',
  http_code: 301,
  preserve_path: true,
  force_ssl: true,
  custom_nginx: '',
  enabled: true,
};

interface HostForm {
  domains: string;
  scheme: 'http' | 'https';
  forward_host: string;
  forward_port: number;
  force_ssl: boolean;
  websockets: boolean;
  fail2ban_enabled: boolean;
  authelia_policy: AutheliaPolicy;
  authelia_access: AutheliaAccess;
  authelia_bypass_paths: string;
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
  fail2ban_enabled: false,
  authelia_policy: 'none',
  authelia_access: 'all',
  authelia_bypass_paths: '',
  client_max_body_size: '50m',
  custom_nginx: '',
  enabled: true,
};

const FAIL2BAN_FILTER_SNIPPET = `[Definition]
# Match HTTP & WebDAV auth failures (401, 403) logged by stackydeck-nginx
failregex = ^<HOST> - [^[]*\\[[^\\]]+\\] "(?:GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH|PROPFIND|PROPPATCH|MKCOL|COPY|MOVE|LOCK|UNLOCK) [^"]*" (?:401|403) \\d+
ignoreregex =`;

const FAIL2BAN_JAIL_SNIPPET = `[stackydeck-proxy]
enabled   = true
port      = http,https
filter    = stackydeck-proxy
logpath   = /var/log/stackydeck-nginx/fail2ban-access.log
backend   = auto
maxretry  = 10
findtime  = 10m
bantime   = 1h
banaction = iptables-multiport
chain     = DOCKER-USER
ignoreip  = 127.0.0.1/8 ::1 172.16.0.0/12 10.0.0.0/8 192.168.0.0/16`;

const FAIL2BAN_SETUP_CMD =
  'cd /opt/stackydeck && ./install.sh --update && ./install.sh --setup-fail2ban';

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
  const [activeTab, setActiveTab] = useState<'hosts' | 'redirects'>('hosts');
  const [hosts, setHosts] = useState<ProxyHost[]>([]);
  const [redirects, setRedirects] = useState<RedirectHost[]>([]);
  const [containers, setContainers] = useState<ContainerInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [editing, setEditing] = useState<ProxyHost | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<HostForm>(EMPTY_FORM);

  const [editingRedirect, setEditingRedirect] = useState<RedirectHost | null>(null);
  const [showRedirectForm, setShowRedirectForm] = useState(false);
  const [redirectForm, setRedirectForm] = useState<RedirectForm>(EMPTY_REDIRECT_FORM);

  const [sslTarget, setSslTarget] = useState<{
    kind: 'host' | 'redirect';
    id: number;
    domains: string[];
    ssl_email: string;
  } | null>(null);
  const [sslEmail, setSslEmail] = useState('');
  const [sslForce, setSslForce] = useState(true);
  const [execModal, setExecModal] = useState<ExecutionOutputState | null>(null);
  const [pendingMigrations, setPendingMigrations] = useState<BaseDomainMigrationInfo[]>([]);
  const [activeMigration, setActiveMigration] = useState<BaseDomainMigrationInfo | null>(null);
  const [newAdminUrl, setNewAdminUrl] = useState<string | null>(null);

  const [showUnproxied, setShowUnproxied] = useState(true);
  const [ignoredContainers, setIgnoredContainers] = useState<string[]>([]);
  const [showIgnoredUnproxied, setShowIgnoredUnproxied] = useState(false);
  const [assistantTarget, setAssistantTarget] = useState<ContainerInfo | null>(null);
  const [assistantDomain, setAssistantDomain] = useState('');
  const [assistantPort, setAssistantPort] = useState('80');
  const [assistantAttachNet, setAssistantAttachNet] = useState(false);
  const [assistantWebsockets, setAssistantWebsockets] = useState(false);
  const [assistantFail2ban, setAssistantFail2ban] = useState(false);
  const [assistantAutheliaPolicy, setAssistantAutheliaPolicy] = useState<AutheliaPolicy>('none');
  const [assistantIssueSsl, setAssistantIssueSsl] = useState(false);
  const [assistantSslEmail, setAssistantSslEmail] = useState('');
  const [assistantForceSsl, setAssistantForceSsl] = useState(true);
  const [assistantError, setAssistantError] = useState<string | null>(null);
  const [fail2banInfo, setFail2banInfo] = useState<ProxyFail2banInfo | null>(null);
  const [autheliaStatus, setAutheliaStatus] = useState<AutheliaStatus | null>(null);
  const [showFail2banModal, setShowFail2banModal] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [selectedHostIds, setSelectedHostIds] = useState<Set<number>>(new Set());
  const [selectedRedirectIds, setSelectedRedirectIds] = useState<Set<number>>(new Set());
  const [confirmBulkHostsDelete, setConfirmBulkHostsDelete] = useState<ProxyHost[] | null>(null);
  const [confirmBulkRedirectsDelete, setConfirmBulkRedirectsDelete] = useState<
    RedirectHost[] | null
  >(null);

  useEffect(() => {
    setSelectedHostIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(hosts.filter((h) => !h.is_protected).map((h) => h.id));
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [hosts]);

  useEffect(() => {
    setSelectedRedirectIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(redirects.map((r) => r.id));
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [redirects]);

  const copySnippet = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    } catch {
      // ignore clipboard error
    }
  };

  const loadAll = async () => {
    setLoading(true);
    try {
      const [h, r, c, pm, f2b, ign, authSt] = await Promise.all([
        apiRequest<ProxyHost[]>('/api/proxy/hosts'),
        apiRequest<RedirectHost[]>('/api/proxy/redirects').catch(() => []),
        apiRequest<ContainerInfo[]>('/api/containers?stats=false').catch(() => []),
        apiRequest<BaseDomainMigrationInfo[]>('/api/proxy/pending-migrations').catch(() => []),
        apiRequest<ProxyFail2banInfo>('/api/proxy/fail2ban-info').catch(() => null),
        apiRequest<string[]>('/api/proxy/ignored-containers').catch(() => []),
        apiRequest<AutheliaStatus>('/api/authelia/status').catch(() => null),
      ]);
      setHosts(h);
      setRedirects(r);
      setContainers(c);
      setPendingMigrations(pm);
      setFail2banInfo(f2b);
      setIgnoredContainers(ign);
      setAutheliaStatus(authSt);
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
      fail2ban_enabled: Boolean(h.fail2ban_enabled),
      authelia_policy: h.authelia_policy ?? 'none',
      authelia_access: h.authelia_access ?? 'all',
      authelia_bypass_paths: h.authelia_bypass_paths ?? '',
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
      fail2ban_enabled: form.fail2ban_enabled,
      authelia_policy: editing?.is_protected ? 'none' : form.authelia_policy,
      authelia_access: editing?.is_protected ? 'all' : form.authelia_access,
      authelia_bypass_paths: editing?.is_protected ? '' : form.authelia_bypass_paths.trim(),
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

  const openCreateRedirect = () => {
    setEditingRedirect(null);
    setRedirectForm({
      ...EMPTY_REDIRECT_FORM,
      forward_domain: baseDomain ? `apps.${baseDomain}` : '',
    });
    setShowRedirectForm(true);
  };

  const openEditRedirect = (r: RedirectHost) => {
    setEditingRedirect(r);
    setRedirectForm({
      domains: r.domains.join(', '),
      forward_scheme:
        r.forward_scheme === 'http' || r.forward_scheme === '$scheme' ? r.forward_scheme : 'https',
      forward_domain: r.forward_domain,
      http_code: r.http_code,
      preserve_path: r.preserve_path,
      force_ssl: r.force_ssl,
      custom_nginx: r.custom_nginx,
      enabled: r.enabled,
    });
    setShowRedirectForm(true);
  };

  const submitRedirectForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    const payload = {
      domains: redirectForm.domains
        .split(/[,\s]+/)
        .map((d) => d.trim())
        .filter(Boolean),
      forward_scheme: redirectForm.forward_scheme,
      forward_domain: redirectForm.forward_domain.trim(),
      http_code: Number(redirectForm.http_code),
      preserve_path: redirectForm.preserve_path,
      force_ssl: redirectForm.force_ssl,
      custom_nginx: redirectForm.custom_nginx,
      enabled: redirectForm.enabled,
    };
    try {
      if (editingRedirect) {
        await apiRequest(`/api/proxy/redirects/${editingRedirect.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setFeedback({ type: 'ok', text: t('proxy.redirects.updated') });
      } else {
        await apiRequest('/api/proxy/redirects', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setFeedback({ type: 'ok', text: t('proxy.redirects.created') });
      }
      setShowRedirectForm(false);
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRedirect = async (r: RedirectHost) => {
    if (!window.confirm(t('proxy.redirects.confirmDelete', { domains: r.domains.join(', ') }))) {
      return;
    }
    setBusy(true);
    try {
      await apiRequest(`/api/proxy/redirects/${r.id}`, { method: 'DELETE' });
      setFeedback({ type: 'ok', text: t('proxy.redirects.deleted') });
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
    const targetKind = sslTarget.kind;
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
      const endpoint =
        targetKind === 'redirect'
          ? `/api/proxy/redirects/${targetId}/ssl`
          : `/api/proxy/hosts/${targetId}/ssl`;
      const res = await apiRequest<{ ok: boolean; output: string }>(endpoint, {
        method: 'POST',
        body: JSON.stringify({ email, force_ssl: force }),
      });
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
    setAssistantFail2ban(false);
    setAssistantAutheliaPolicy('none');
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
          fail2ban_enabled: assistantFail2ban,
          authelia_policy: autheliaStatus?.enabled ? assistantAutheliaPolicy : 'none',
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

  const handleIgnoreContainer = async (name: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ ok: boolean; ignored: string[] }>(
        '/api/proxy/ignored-containers',
        {
          method: 'POST',
          body: JSON.stringify({ name }),
        }
      );
      setIgnoredContainers(res.ignored || []);
      if (
        assistantTarget &&
        assistantTarget.name.trim().toLowerCase() === name.trim().toLowerCase()
      ) {
        setAssistantTarget(null);
      }
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleUnignoreContainer = async (name: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ ok: boolean; ignored: string[] }>(
        `/api/proxy/ignored-containers/${encodeURIComponent(name)}`,
        {
          method: 'DELETE',
        }
      );
      setIgnoredContainers(res.ignored || []);
      setShowUnproxied(true);
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const ignoredSet = new Set(ignoredContainers.map((n) => n.trim().toLowerCase()));
  const allUnproxiedContainers = containers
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
  const unproxiedContainers = allUnproxiedContainers.filter(
    (c) => !ignoredSet.has(c.name.trim().toLowerCase())
  );
  const ignoredUnproxiedContainers = allUnproxiedContainers.filter((c) =>
    ignoredSet.has(c.name.trim().toLowerCase())
  );

  const assistantPorts = assistantTarget ? detectContainerPorts(assistantTarget).ports : [];

  const userHosts = hosts.filter((h) => !h.is_protected);
  const protectedHosts = hosts.filter((h) => h.is_protected);

  const selectedUserHosts = userHosts.filter((h) => selectedHostIds.has(h.id));
  const allUserHostsSelected =
    userHosts.length > 0 && selectedUserHosts.length === userHosts.length;
  const someUserHostsSelected =
    selectedUserHosts.length > 0 && selectedUserHosts.length < userHosts.length;

  const selectedRedirects = redirects.filter((r) => selectedRedirectIds.has(r.id));
  const allRedirectsSelected =
    redirects.length > 0 && selectedRedirects.length === redirects.length;
  const someRedirectsSelected =
    selectedRedirects.length > 0 && selectedRedirects.length < redirects.length;

  const toggleSelectHost = (id: number) => {
    setSelectedHostIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllHosts = () => {
    if (allUserHostsSelected) setSelectedHostIds(new Set());
    else setSelectedHostIds(new Set(userHosts.map((h) => h.id)));
  };

  const toggleSelectRedirect = (id: number) => {
    setSelectedRedirectIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllRedirects = () => {
    if (allRedirectsSelected) setSelectedRedirectIds(new Set());
    else setSelectedRedirectIds(new Set(redirects.map((r) => r.id)));
  };

  const handleBulkHostsAction = async (
    action: 'enable' | 'disable' | 'delete',
    targets: ProxyHost[]
  ) => {
    if (targets.length === 0) return;
    setConfirmBulkHostsDelete(null);
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<BulkProxyActionResponse>('/api/proxy/hosts/bulk', {
        method: 'POST',
        body: JSON.stringify({ ids: targets.map((h) => h.id), action }),
      });
      const baseMsg =
        action === 'enable'
          ? t('proxy.bulk.enabledOk', { count: res.count })
          : action === 'disable'
            ? t('proxy.bulk.disabledOk', { count: res.count })
            : t('proxy.bulk.deletedOk', { count: res.count });
      setFeedback({
        type: res.errors.length > 0 ? 'err' : 'ok',
        text: res.errors.length > 0 ? `${baseMsg}\n${res.errors.join('\n')}` : baseMsg,
      });
      if (action === 'delete') setSelectedHostIds(new Set());
      await loadAll();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleBulkRedirectsAction = async (
    action: 'enable' | 'disable' | 'delete',
    targets: RedirectHost[]
  ) => {
    if (targets.length === 0) return;
    setConfirmBulkRedirectsDelete(null);
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<BulkProxyActionResponse>('/api/proxy/redirects/bulk', {
        method: 'POST',
        body: JSON.stringify({ ids: targets.map((r) => r.id), action }),
      });
      const baseMsg =
        action === 'enable'
          ? t('proxy.bulk.enabledOk', { count: res.count })
          : action === 'disable'
            ? t('proxy.bulk.disabledOk', { count: res.count })
            : t('proxy.bulk.deletedOk', { count: res.count });
      setFeedback({
        type: res.errors.length > 0 ? 'err' : 'ok',
        text: res.errors.length > 0 ? `${baseMsg}\n${res.errors.join('\n')}` : baseMsg,
      });
      if (action === 'delete') setSelectedRedirectIds(new Set());
      await loadAll();
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const renderHostMobileCards = (list: ProxyHost[], selectable = false) => (
    <div className="divide-y divide-slate-800/70 lg:hidden">
      {selectable && list.length > 0 && (
        <div className="flex items-center gap-2 px-3.5 py-2 text-xs text-slate-300">
          <SelectAllCheckbox
            checked={allUserHostsSelected}
            indeterminate={someUserHostsSelected}
            disabled={busy}
            title={t('bulk.selectAll')}
            ariaLabel={t('bulk.selectAll')}
            onChange={toggleSelectAllHosts}
          />
          <span>{t('bulk.selectAll')}</span>
        </div>
      )}
      {list.map((h) => {
        const proto = h.ssl_enabled && h.cert_exists ? 'https' : 'http';
        const isSelected = selectable && selectedHostIds.has(h.id);
        return (
          <div
            key={h.id}
            className={`space-y-2.5 p-3.5 text-xs ${isSelected ? 'bg-sky-500/10' : ''}`}
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-2">
                {selectable && (
                  <input
                    type="checkbox"
                    checked={isSelected}
                    disabled={busy}
                    title={t('bulk.selectItem', { name: h.domains.join(', ') })}
                    aria-label={t('bulk.selectItem', { name: h.domains.join(', ') })}
                    onChange={() => toggleSelectHost(h.id)}
                    className="mt-1 h-4 w-4 shrink-0 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                  />
                )}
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
                {h.fail2ban_enabled && (
                  <span
                    title={t('proxy.fail2ban.badgeTooltip')}
                    className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-300 ring-1 ring-violet-500/30"
                  >
                    <Shield className="h-2.5 w-2.5" />
                    Fail2ban
                  </span>
                )}
                {!h.is_protected && h.authelia_policy && h.authelia_policy !== 'none' && (
                  <span
                    title={t(
                      autheliaStatus?.enabled
                        ? 'proxy.authelia.badgeTooltip'
                        : 'proxy.authelia.badgeDisabledTooltip'
                    )}
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 ${
                      autheliaStatus?.enabled
                        ? 'bg-sky-500/15 text-sky-300 ring-sky-500/30'
                        : 'bg-slate-800 text-slate-400 ring-slate-700'
                    }`}
                  >
                    <ShieldCheck className="h-2.5 w-2.5" />
                    {h.authelia_policy === 'two_factor' ? 'SSO 2FA' : 'SSO 1FA'}
                    {h.authelia_access === 'admins' ? ' · Admin' : ''}
                  </span>
                )}
              </div>

              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setSslTarget({
                      kind: 'host',
                      id: h.id,
                      domains: h.domains,
                      ssl_email: h.ssl_email,
                    });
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

  const renderHostTable = (list: ProxyHost[], selectable = false) => (
    <div className="hidden overflow-x-auto lg:block">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
          <tr>
            {selectable && (
              <th className="w-10 px-4 py-3">
                <SelectAllCheckbox
                  checked={allUserHostsSelected}
                  indeterminate={someUserHostsSelected}
                  disabled={busy || list.length === 0}
                  title={t('bulk.selectAll')}
                  ariaLabel={t('bulk.selectAll')}
                  onChange={toggleSelectAllHosts}
                />
              </th>
            )}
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
            const isSelected = selectable && selectedHostIds.has(h.id);
            return (
              <tr
                key={h.id}
                className={isSelected ? 'bg-sky-500/10 hover:bg-sky-500/15' : 'hover:bg-slate-800/40'}
              >
                {selectable && (
                  <td className="w-10 px-4 py-3">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      disabled={busy}
                      title={t('bulk.selectItem', { name: h.domains.join(', ') })}
                      aria-label={t('bulk.selectItem', { name: h.domains.join(', ') })}
                      onChange={() => toggleSelectHost(h.id)}
                      className="h-4 w-4 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                    />
                  </td>
                )}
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
                    {h.fail2ban_enabled && (
                      <span
                        title={t('proxy.fail2ban.badgeTooltip')}
                        className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-2 py-0.5 text-[11px] font-medium text-violet-300 ring-1 ring-violet-500/30"
                      >
                        <Shield className="h-3 w-3" />
                        Fail2ban
                      </span>
                    )}
                    {!h.is_protected && h.authelia_policy && h.authelia_policy !== 'none' && (
                      <span
                        title={t(
                          autheliaStatus?.enabled
                            ? 'proxy.authelia.badgeTooltip'
                            : 'proxy.authelia.badgeDisabledTooltip'
                        )}
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${
                          autheliaStatus?.enabled
                            ? 'bg-sky-500/15 text-sky-300 ring-sky-500/30'
                            : 'bg-slate-800 text-slate-400 ring-slate-700'
                        }`}
                      >
                        <ShieldCheck className="h-3 w-3" />
                        {h.authelia_policy === 'two_factor' ? 'SSO 2FA' : 'SSO 1FA'}
                        {h.authelia_access === 'admins' ? ' · Admin' : ''}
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
                        setSslTarget({
                        kind: 'host',
                        id: h.id,
                        domains: h.domains,
                        ssl_email: h.ssl_email,
                      });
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
      <StickyPageHeader className="space-y-3">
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
            title={t('proxy.fail2ban.tooltipBtn')}
            onClick={() => setShowFail2banModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-xs font-medium text-violet-300 hover:bg-violet-500/20"
          >
            <Shield className="h-3.5 w-3.5" />
            {t('proxy.fail2ban.btn')}
            {(fail2banInfo?.enabled_hosts_count ?? 0) > 0 && (
              <span className="rounded-full bg-violet-500/25 px-1.5 py-0.5 font-mono text-[10px] text-violet-200">
                {fail2banInfo?.enabled_hosts_count}
              </span>
            )}
            {(fail2banInfo?.enabled_hosts_count ?? 0) > 0 && !fail2banInfo?.log_dir_mounted && (
              <span
                className="h-2 w-2 rounded-full bg-amber-400"
                aria-hidden="true"
              />
            )}
          </button>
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
            title={
              activeTab === 'redirects'
                ? t('proxy.redirects.tooltip.newBtn')
                : t('proxy.tooltip.newHost')
            }
            onClick={activeTab === 'redirects' ? openCreateRedirect : openCreate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500"
          >
            <Plus className="h-3.5 w-3.5" />
            {activeTab === 'redirects' ? t('proxy.redirects.newBtn') : t('proxy.newHostBtn')}
          </button>
        </div>
      </div>

      {/* Tabs: Proxy Hosts / Redirections */}
      <div
        role="tablist"
        className="flex gap-1 overflow-x-auto border-b border-slate-800"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'hosts'}
          title={t('proxy.tabs.tooltip.hosts')}
          onClick={() => setActiveTab('hosts')}
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
            activeTab === 'hosts'
              ? 'border-sky-400 text-sky-300'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <Globe className="h-3.5 w-3.5" />
          {t('proxy.tabs.hosts')}
          <span className="rounded-full bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
            {hosts.length}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'redirects'}
          title={t('proxy.tabs.tooltip.redirects')}
          onClick={() => setActiveTab('redirects')}
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
            activeTab === 'redirects'
              ? 'border-sky-400 text-sky-300'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <CornerUpRight className="h-3.5 w-3.5" />
          {t('proxy.tabs.redirects')}
          <span className="rounded-full bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
            {redirects.length}
          </span>
        </button>
      </div>
      </StickyPageHeader>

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

      {activeTab === 'hosts' && unproxiedContainers.length > 0 && (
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
                    <div className="flex w-full shrink-0 flex-wrap items-center gap-2 sm:w-auto">
                      <button
                        type="button"
                        disabled={busy}
                        title={t('proxy.tooltip.ignoreUnproxied', { name: c.name })}
                        onClick={() => handleIgnoreContainer(c.name)}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-50 sm:flex-none sm:py-1.5"
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                        {t('proxy.unproxied.ignore')}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        title={t('proxy.tooltip.configureAssistant')}
                        onClick={() => openAssistant(c)}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50 sm:flex-none sm:py-1.5"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {t('proxy.unproxied.configure')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {activeTab === 'hosts' ? (
        loading && hosts.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70">
            <LoadingSpinner />
          </div>
        ) : (
          <div className="space-y-5">
            {/* Application proxy hosts */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">
                  {t('proxy.section.user')} ({userHosts.length})
                </h3>
                <BulkActionBar
                  count={selectedUserHosts.length}
                  busy={busy}
                  onClear={() => setSelectedHostIds(new Set())}
                >
                  <button
                    type="button"
                    disabled={busy || selectedUserHosts.length === 0}
                    title={t('bulk.tooltip.enable')}
                    onClick={() => handleBulkHostsAction('enable', selectedUserHosts)}
                    className={bulkBtnClass(selectedUserHosts.length > 0, 'emerald')}
                  >
                    <Check className="h-3 w-3" />
                    {t('bulk.action.enable')}
                  </button>
                  <button
                    type="button"
                    disabled={busy || selectedUserHosts.length === 0}
                    title={t('bulk.tooltip.disable')}
                    onClick={() => handleBulkHostsAction('disable', selectedUserHosts)}
                    className={bulkBtnClass(selectedUserHosts.length > 0, 'amber')}
                  >
                    <X className="h-3 w-3" />
                    {t('bulk.action.disable')}
                  </button>
                  <button
                    type="button"
                    disabled={busy || selectedUserHosts.length === 0}
                    title={t('bulk.tooltip.delete')}
                    onClick={() => setConfirmBulkHostsDelete(selectedUserHosts)}
                    className={bulkBtnClass(selectedUserHosts.length > 0, 'rose')}
                  >
                    <Trash2 className="h-3 w-3" />
                    {t('bulk.action.delete')}
                  </button>
                </BulkActionBar>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-900/70">
                {hosts.length === 0 ? (
                  <div className="p-8 text-center text-sm text-slate-500">{t('proxy.empty')}</div>
                ) : userHosts.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-500">
                    {t('proxy.section.userEmpty')}
                  </div>
                ) : (
                  <>
                    {renderHostMobileCards(userHosts, true)}
                    {renderHostTable(userHosts, true)}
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

            {/* Discreet list of ignored (non-exposed) containers */}
            {ignoredUnproxiedContainers.length > 0 && (
              <div className="rounded-xl border border-slate-800 bg-slate-900/50">
                <button
                  type="button"
                  title={t('proxy.tooltip.toggleIgnored')}
                  onClick={() => setShowIgnoredUnproxied((v) => !v)}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
                >
                  <div>
                    <div className="flex items-center gap-2 text-xs font-medium text-slate-300">
                      <EyeOff className="h-3.5 w-3.5 text-slate-400" />
                      <span>
                        {t('proxy.ignored.title', { count: ignoredUnproxiedContainers.length })}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-500">
                      {t('proxy.ignored.subtitle')}
                    </p>
                  </div>
                  {showIgnoredUnproxied ? (
                    <ChevronUp className="h-4 w-4 shrink-0 text-slate-400" />
                  ) : (
                    <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                  )}
                </button>

                {showIgnoredUnproxied && (
                  <div className="divide-y divide-slate-800/70 border-t border-slate-800">
                    {ignoredUnproxiedContainers.map((c) => {
                      const running = c.state === 'running';
                      const isDb = isLikelyDatabaseContainer(c);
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
                              <span className="font-medium text-slate-200">{c.name}</span>
                              {c.stack && (
                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                                  {c.stack}
                                </span>
                              )}
                              {isDb && (
                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                                  {t('proxy.unproxied.dbBadge')}
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono text-[11px] text-slate-500">
                              {c.image}
                            </div>
                          </div>
                          <div className="flex w-full shrink-0 flex-wrap items-center gap-2 sm:w-auto">
                            <button
                              type="button"
                              disabled={busy}
                              title={t('proxy.tooltip.unignore', { name: c.name })}
                              onClick={() => handleUnignoreContainer(c.name)}
                              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-700 hover:text-white disabled:opacity-50 sm:flex-none"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              {t('proxy.ignored.restore')}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              title={t('proxy.tooltip.configureAssistant')}
                              onClick={() => openAssistant(c)}
                              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/20 disabled:opacity-50 sm:flex-none"
                            >
                              <Sparkles className="h-3.5 w-3.5" />
                              {t('proxy.unproxied.configure')}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )
      ) : (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-2.5">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">
              {t('proxy.tabs.redirects')} ({redirects.length})
            </h3>
            <BulkActionBar
              count={selectedRedirects.length}
              busy={busy}
              onClear={() => setSelectedRedirectIds(new Set())}
            >
              <button
                type="button"
                disabled={busy || selectedRedirects.length === 0}
                title={t('bulk.tooltip.enable')}
                onClick={() => handleBulkRedirectsAction('enable', selectedRedirects)}
                className={bulkBtnClass(selectedRedirects.length > 0, 'emerald')}
              >
                <Check className="h-3 w-3" />
                {t('bulk.action.enable')}
              </button>
              <button
                type="button"
                disabled={busy || selectedRedirects.length === 0}
                title={t('bulk.tooltip.disable')}
                onClick={() => handleBulkRedirectsAction('disable', selectedRedirects)}
                className={bulkBtnClass(selectedRedirects.length > 0, 'amber')}
              >
                <X className="h-3 w-3" />
                {t('bulk.action.disable')}
              </button>
              <button
                type="button"
                disabled={busy || selectedRedirects.length === 0}
                title={t('bulk.tooltip.delete')}
                onClick={() => setConfirmBulkRedirectsDelete(selectedRedirects)}
                className={bulkBtnClass(selectedRedirects.length > 0, 'rose')}
              >
                <Trash2 className="h-3 w-3" />
                {t('bulk.action.delete')}
              </button>
            </BulkActionBar>
          </div>
          {loading && redirects.length === 0 ? (
            <LoadingSpinner />
          ) : redirects.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              {t('proxy.redirects.empty')}
            </div>
          ) : (
            <>
              <div className="divide-y divide-slate-800/70 lg:hidden">
                <div className="flex items-center gap-2 px-3.5 py-2 text-xs text-slate-300">
                  <SelectAllCheckbox
                    checked={allRedirectsSelected}
                    indeterminate={someRedirectsSelected}
                    disabled={busy}
                    title={t('bulk.selectAll')}
                    ariaLabel={t('bulk.selectAll')}
                    onChange={toggleSelectAllRedirects}
                  />
                  <span>{t('bulk.selectAll')}</span>
                </div>
                {redirects.map((r) => {
                  const proto = r.ssl_enabled && r.cert_exists ? 'https' : 'http';
                  const destUrl = `${r.forward_scheme}://${r.forward_domain}${r.preserve_path ? '$request_uri' : ''}`;
                  const isSelected = selectedRedirectIds.has(r.id);
                  return (
                    <div
                      key={r.id}
                      className={`space-y-2.5 p-3.5 text-xs ${isSelected ? 'bg-sky-500/10' : ''}`}
                    >
                      <div className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          disabled={busy}
                          title={t('bulk.selectItem', { name: r.domains.join(', ') })}
                          aria-label={t('bulk.selectItem', { name: r.domains.join(', ') })}
                          onChange={() => toggleSelectRedirect(r.id)}
                          className="mt-1 h-4 w-4 shrink-0 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                        />
                        <div className="flex flex-wrap gap-1.5">
                        {r.domains.map((d) => (
                          <a
                            key={d}
                            href={`${proto}://${d}`}
                            target="_blank"
                            rel="noreferrer"
                            title={`${proto}://${d}`}
                            className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-1 font-mono text-xs text-sky-300 hover:bg-slate-700"
                          >
                            <CornerUpRight className="h-3 w-3 shrink-0" />
                            <span className="truncate">{d}</span>
                            <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-60" />
                          </a>
                        ))}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-300">
                        <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-300">
                          {r.http_code}
                        </span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-slate-500" />
                        <span className="break-all">{destUrl}</span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {r.ssl_enabled && r.cert_exists ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-400">
                              <Lock className="h-3 w-3" />
                              Let&apos;s Encrypt {r.force_ssl ? t('proxy.forceHttps') : ''}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">
                              <LockOpen className="h-3 w-3" />
                              {t('proxy.httpOnly')}
                            </span>
                          )}
                          {r.preserve_path && (
                            <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
                              {t('proxy.redirects.preservePathBadge')}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            title={t('proxy.redirects.tooltip.ssl')}
                            onClick={() => {
                              setSslTarget({
                                kind: 'redirect',
                                id: r.id,
                                domains: r.domains,
                                ssl_email: r.ssl_email,
                              });
                              setSslEmail(r.ssl_email || defaultEmail || '');
                              setSslForce(r.force_ssl);
                            }}
                            className="rounded-md bg-emerald-600/20 p-2 text-emerald-400 hover:bg-emerald-600/30"
                          >
                            <Lock className="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            title={t('proxy.redirects.tooltip.edit')}
                            onClick={() => openEditRedirect(r)}
                            className="rounded-md bg-slate-800 p-2 text-slate-200 hover:bg-slate-700"
                          >
                            <Pencil className="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            title={t('proxy.redirects.tooltip.delete')}
                            onClick={() => handleDeleteRedirect(r)}
                            className="rounded-md bg-rose-600/20 p-2 text-rose-400 hover:bg-rose-600/30"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="hidden overflow-x-auto lg:block">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
                    <tr>
                      <th className="w-10 px-4 py-3">
                        <SelectAllCheckbox
                          checked={allRedirectsSelected}
                          indeterminate={someRedirectsSelected}
                          disabled={busy || redirects.length === 0}
                          title={t('bulk.selectAll')}
                          ariaLabel={t('bulk.selectAll')}
                          onChange={toggleSelectAllRedirects}
                        />
                      </th>
                      <th className="px-4 py-3">{t('proxy.colDomains')}</th>
                      <th className="px-4 py-3">{t('proxy.redirects.colDestination')}</th>
                      <th className="px-4 py-3">{t('proxy.colSsl')}</th>
                      <th className="px-4 py-3">{t('proxy.colStatus')}</th>
                      <th className="px-4 py-3 text-right">{t('proxy.colActions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {redirects.map((r) => {
                      const proto = r.ssl_enabled && r.cert_exists ? 'https' : 'http';
                      const destUrl = `${r.forward_scheme}://${r.forward_domain}${r.preserve_path ? '$request_uri' : ''}`;
                      const isSelected = selectedRedirectIds.has(r.id);
                      return (
                        <tr
                          key={r.id}
                          className={isSelected ? 'bg-sky-500/10 hover:bg-sky-500/15' : 'hover:bg-slate-800/40'}
                        >
                          <td className="w-10 px-4 py-3">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              disabled={busy}
                              title={t('bulk.selectItem', { name: r.domains.join(', ') })}
                              aria-label={t('bulk.selectItem', { name: r.domains.join(', ') })}
                              onChange={() => toggleSelectRedirect(r.id)}
                              className="h-4 w-4 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                            />
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap gap-1.5">
                              {r.domains.map((d) => (
                                <a
                                  key={d}
                                  href={`${proto}://${d}`}
                                  target="_blank"
                                  rel="noreferrer"
                                  title={`${proto}://${d}`}
                                  className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-0.5 font-mono text-xs text-sky-300 hover:bg-slate-700"
                                >
                                  <CornerUpRight className="h-3 w-3" />
                                  {d}
                                  <ExternalLink className="h-2.5 w-2.5 opacity-60" />
                                </a>
                              ))}
                            </div>
                          </td>
                          <td className="px-4 py-3 font-mono text-xs text-slate-300">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-300">
                                {r.http_code}
                              </span>
                              <span>{destUrl}</span>
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {r.ssl_enabled && r.cert_exists ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-400">
                                  <Lock className="h-3 w-3" />
                                  Let&apos;s Encrypt {r.force_ssl ? t('proxy.forceHttps') : ''}
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-300">
                                  <LockOpen className="h-3 w-3" />
                                  {t('proxy.httpOnly')}
                                </span>
                              )}
                              {r.preserve_path && (
                                <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                                  {t('proxy.redirects.preservePathBadge')}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`rounded-full px-2 py-0.5 text-xs ${
                                r.enabled
                                  ? 'bg-emerald-500/15 text-emerald-400'
                                  : 'bg-slate-700/60 text-slate-400'
                              }`}
                            >
                              {r.enabled ? t('proxy.enabled') : t('proxy.disabled')}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex justify-end gap-1">
                              <button
                                type="button"
                                title={t('proxy.redirects.tooltip.ssl')}
                                onClick={() => {
                                  setSslTarget({
                                    kind: 'redirect',
                                    id: r.id,
                                    domains: r.domains,
                                    ssl_email: r.ssl_email,
                                  });
                                  setSslEmail(r.ssl_email || defaultEmail || '');
                                  setSslForce(r.force_ssl);
                                }}
                                className="rounded-md bg-emerald-600/20 p-1.5 text-emerald-400 hover:bg-emerald-600/30"
                              >
                                <Lock className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                title={t('proxy.redirects.tooltip.edit')}
                                onClick={() => openEditRedirect(r)}
                                className="rounded-md bg-slate-800 p-1.5 text-slate-200 hover:bg-slate-700"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                title={t('proxy.redirects.tooltip.delete')}
                                onClick={() => handleDeleteRedirect(r)}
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
              </div>
            </>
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

              <div className="rounded-lg border border-violet-500/25 bg-violet-500/5 p-3 text-xs">
                <label className="flex items-center gap-2 font-medium text-violet-200">
                  <input
                    type="checkbox"
                    checked={form.fail2ban_enabled}
                    onChange={(e) => setForm({ ...form, fail2ban_enabled: e.target.checked })}
                  />
                  <Shield className="h-3.5 w-3.5 text-violet-400" />
                  <span>{t('proxy.modal.fail2banLabel')}</span>
                </label>
                <p className="mt-1 pl-6 text-[11px] text-slate-400">
                  {t('proxy.modal.fail2banHelp')}
                </p>
              </div>

              {!editing?.is_protected && (
                <div className="space-y-3 rounded-lg border border-sky-500/25 bg-sky-500/5 p-3 text-xs">
                  <div className="flex items-center gap-2 font-medium text-sky-200">
                    <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />
                    <span>{t('proxy.authelia.sectionTitle')}</span>
                  </div>
                  {!autheliaStatus?.enabled && (
                    <p className="text-[11px] text-amber-300/90">
                      {t('proxy.authelia.disabledHint')}
                    </p>
                  )}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-slate-400">
                        {t('proxy.authelia.policyLabel')}
                      </label>
                      <select
                        value={form.authelia_policy}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            authelia_policy: e.target.value as AutheliaPolicy,
                          })
                        }
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
                      >
                        <option value="none">{t('proxy.authelia.policyNone')}</option>
                        <option value="one_factor">{t('proxy.authelia.policy1fa')}</option>
                        <option value="two_factor">{t('proxy.authelia.policy2fa')}</option>
                      </select>
                    </div>
                    {form.authelia_policy !== 'none' && (
                      <div>
                        <label className="mb-1 block text-[11px] text-slate-400">
                          {t('proxy.authelia.accessLabel')}
                        </label>
                        <select
                          value={form.authelia_access}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              authelia_access: e.target.value as AutheliaAccess,
                            })
                          }
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
                        >
                          <option value="all">{t('proxy.authelia.accessAll')}</option>
                          <option value="admins">{t('proxy.authelia.accessAdmins')}</option>
                        </select>
                      </div>
                    )}
                  </div>
                  {form.authelia_policy !== 'none' && (
                    <div>
                      <label className="mb-1 block text-[11px] text-slate-400">
                        {t('proxy.authelia.bypassLabel')}
                      </label>
                      <input
                        value={form.authelia_bypass_paths}
                        onChange={(e) =>
                          setForm({ ...form, authelia_bypass_paths: e.target.value })
                        }
                        placeholder="/api/, /webhooks/"
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                      />
                      <p className="mt-1 text-[11px] text-slate-400">
                        {t('proxy.authelia.bypassHelp')}
                      </p>
                    </div>
                  )}
                </div>
              )}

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

      {/* Create / Edit Redirection Modal */}
      {showRedirectForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <form
            onSubmit={submitRedirectForm}
            className="flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                <CornerUpRight className="h-4 w-4 text-sky-400" />
                {editingRedirect
                  ? t('proxy.redirects.modal.editTitle')
                  : t('proxy.redirects.modal.createTitle')}
              </h3>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setShowRedirectForm(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-5">
              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  {t('proxy.redirects.modal.domainsLabel')}
                </label>
                <input
                  required
                  value={redirectForm.domains}
                  onChange={(e) =>
                    setRedirectForm({ ...redirectForm, domains: e.target.value })
                  }
                  placeholder={t('proxy.redirects.modal.domainsPlaceholder')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs text-slate-400">
                    {t('proxy.redirects.modal.schemeLabel')}
                  </label>
                  <select
                    value={redirectForm.forward_scheme}
                    onChange={(e) =>
                      setRedirectForm({
                        ...redirectForm,
                        forward_scheme: e.target.value as 'https' | 'http' | '$scheme',
                      })
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  >
                    <option value="https">https://</option>
                    <option value="http">http://</option>
                    <option value="$scheme">{t('proxy.redirects.modal.schemeAuto')}</option>
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-xs text-slate-400">
                    {t('proxy.redirects.modal.targetLabel')}
                  </label>
                  <input
                    required
                    value={redirectForm.forward_domain}
                    onChange={(e) =>
                      setRedirectForm({ ...redirectForm, forward_domain: e.target.value })
                    }
                    placeholder={t('proxy.redirects.modal.targetPlaceholder')}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  {t('proxy.redirects.modal.codeLabel')}
                </label>
                <select
                  value={redirectForm.http_code}
                  onChange={(e) =>
                    setRedirectForm({ ...redirectForm, http_code: Number(e.target.value) })
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                >
                  <option value={301}>{t('proxy.redirects.modal.code301')}</option>
                  <option value={302}>{t('proxy.redirects.modal.code302')}</option>
                  <option value={307}>{t('proxy.redirects.modal.code307')}</option>
                  <option value={308}>{t('proxy.redirects.modal.code308')}</option>
                </select>
              </div>

              <div className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-[11px]">
                <div className="mb-0.5 text-slate-500">
                  {t('proxy.redirects.modal.previewLabel')}
                </div>
                <code className="break-all font-mono text-sky-300">
                  return {redirectForm.http_code} {redirectForm.forward_scheme}://
                  {redirectForm.forward_domain
                    .trim()
                    .replace(/^https?:\/\//i, '')
                    .replace(redirectForm.preserve_path ? /\/+$/ : /$^/, '') || 'apps.example.com'}
                  {redirectForm.preserve_path ? '$request_uri' : ''};
                </code>
              </div>

              <div className="flex flex-col gap-2 text-xs text-slate-300">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={redirectForm.preserve_path}
                    onChange={(e) =>
                      setRedirectForm({ ...redirectForm, preserve_path: e.target.checked })
                    }
                  />
                  {t('proxy.redirects.modal.preservePath')}
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={redirectForm.force_ssl}
                    onChange={(e) =>
                      setRedirectForm({ ...redirectForm, force_ssl: e.target.checked })
                    }
                  />
                  {t('proxy.redirects.modal.forceSsl')}
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={redirectForm.enabled}
                    onChange={(e) =>
                      setRedirectForm({ ...redirectForm, enabled: e.target.checked })
                    }
                  />
                  {t('proxy.redirects.modal.enabled')}
                </label>
              </div>

              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  {t('proxy.redirects.modal.customNginxLabel')}
                </label>
                <textarea
                  rows={3}
                  value={redirectForm.custom_nginx}
                  onChange={(e) =>
                    setRedirectForm({ ...redirectForm, custom_nginx: e.target.value })
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 font-mono text-xs text-slate-200"
                />
              </div>
            </div>

            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                title={t('common.cancel')}
                onClick={() => setShowRedirectForm(false)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                title={editingRedirect ? t('proxy.modal.saveReload') : t('proxy.modal.createReload')}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {editingRedirect ? t('proxy.modal.saveReload') : t('proxy.modal.createReload')}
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

                <label className="flex items-center gap-2 text-violet-200">
                  <input
                    type="checkbox"
                    checked={assistantFail2ban}
                    onChange={(e) => setAssistantFail2ban(e.target.checked)}
                  />
                  <Shield className="h-3.5 w-3.5 text-violet-400" />
                  <span>{t('proxy.assistant.fail2ban')}</span>
                </label>

                {autheliaStatus?.enabled && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span className="inline-flex items-center gap-1.5 text-sky-200">
                      <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />
                      {t('proxy.authelia.sectionTitle')}
                    </span>
                    <select
                      value={assistantAutheliaPolicy}
                      onChange={(e) =>
                        setAssistantAutheliaPolicy(e.target.value as AutheliaPolicy)
                      }
                      className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-white focus:border-sky-500 focus:outline-none"
                    >
                      <option value="none">{t('proxy.authelia.policyNone')}</option>
                      <option value="one_factor">{t('proxy.authelia.policy1fa')}</option>
                      <option value="two_factor">{t('proxy.authelia.policy2fa')}</option>
                    </select>
                  </div>
                )}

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

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                disabled={busy}
                title={t('proxy.assistant.tooltip.doNotExpose', { name: assistantTarget.name })}
                onClick={() => handleIgnoreContainer(assistantTarget.name)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-40"
              >
                <EyeOff className="h-3.5 w-3.5" />
                {t('proxy.assistant.doNotExpose')}
              </button>
              <div className="flex items-center gap-2">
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

      {showFail2banModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <div className="flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <div className="flex items-center gap-2">
                <Shield className="h-5 w-5 text-violet-400" />
                <h3 className="text-base font-semibold text-white">
                  {t('proxy.fail2ban.modalTitle')}
                </h3>
              </div>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setShowFail2banModal(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs sm:p-5">
              <p className="text-slate-300">{t('proxy.fail2ban.intro')}</p>

              {/* Live status summary */}
              <div
                className={`rounded-lg border p-3 ${
                  fail2banInfo?.log_dir_mounted
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                    : 'border-amber-500/40 bg-amber-500/10 text-amber-100'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold">
                    {fail2banInfo?.log_dir_mounted
                      ? t('proxy.fail2ban.statusMounted')
                      : t('proxy.fail2ban.statusNotMounted')}
                  </div>
                  <span className="rounded-full bg-slate-950/60 px-2 py-0.5 font-mono text-[11px]">
                    {t('proxy.fail2ban.enabledCount', {
                      count: fail2banInfo?.enabled_hosts_count ?? hosts.filter((h) => h.enabled && h.fail2ban_enabled).length,
                    })}
                  </span>
                </div>
                <div className="mt-1.5 font-mono text-[11px] opacity-90">
                  {fail2banInfo?.log_file_path || '/var/log/stackydeck-nginx/fail2ban-access.log'}
                </div>
                {!fail2banInfo?.log_dir_mounted && (
                  <p className="mt-1.5 text-[11px] text-amber-200/90">
                    {t('proxy.fail2ban.mountReminder')}
                  </p>
                )}
              </div>

              {/* Quick setup command */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">
                    {t('proxy.fail2ban.quickSetupTitle')}
                  </span>
                  <button
                    type="button"
                    title={t('tooltip.copyCmd')}
                    onClick={() => copySnippet('cmd', FAIL2BAN_SETUP_CMD)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                  >
                    {copiedKey === 'cmd' ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-400" />
                        {t('shell.update.copied')}
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        {t('shell.update.copyCmd')}
                      </>
                    )}
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] text-sky-300">
                  {FAIL2BAN_SETUP_CMD}
                </pre>
              </div>

              {/* Manual filter snippet */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">
                    {t('proxy.fail2ban.filterTitle')}
                  </span>
                  <button
                    type="button"
                    title={t('tooltip.copyCmd')}
                    onClick={() => copySnippet('filter', FAIL2BAN_FILTER_SNIPPET)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                  >
                    {copiedKey === 'filter' ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-400" />
                        {t('shell.update.copied')}
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        {t('shell.update.copyCmd')}
                      </>
                    )}
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] text-slate-200">
                  {FAIL2BAN_FILTER_SNIPPET}
                </pre>
              </div>

              {/* Manual jail snippet */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">
                    {t('proxy.fail2ban.jailTitle')}
                  </span>
                  <button
                    type="button"
                    title={t('tooltip.copyCmd')}
                    onClick={() => copySnippet('jail', FAIL2BAN_JAIL_SNIPPET)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                  >
                    {copiedKey === 'jail' ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-400" />
                        {t('shell.update.copied')}
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        {t('shell.update.copyCmd')}
                      </>
                    )}
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] text-slate-200">
                  {FAIL2BAN_JAIL_SNIPPET}
                </pre>
              </div>

              <p className="text-[11px] text-slate-400">{t('proxy.fail2ban.dockerUserNote')}</p>
            </div>

            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                title={t('common.close')}
                onClick={() => setShowFail2banModal(false)}
                className="rounded-lg bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmBulkHostsDelete && (
        <BulkConfirmModal
          title={t('proxy.bulk.deleteTitle', { count: confirmBulkHostsDelete.length })}
          description={t('proxy.bulk.deleteDesc', { count: confirmBulkHostsDelete.length })}
          items={confirmBulkHostsDelete.map((h) => h.domains.join(', '))}
          confirmLabel={t('proxy.bulk.deleteConfirm', { count: confirmBulkHostsDelete.length })}
          confirmVariant="danger"
          busy={busy}
          onConfirm={() => handleBulkHostsAction('delete', confirmBulkHostsDelete)}
          onClose={() => setConfirmBulkHostsDelete(null)}
        />
      )}

      {confirmBulkRedirectsDelete && (
        <BulkConfirmModal
          title={t('proxy.redirects.bulk.deleteTitle', {
            count: confirmBulkRedirectsDelete.length,
          })}
          description={t('proxy.redirects.bulk.deleteDesc', {
            count: confirmBulkRedirectsDelete.length,
          })}
          items={confirmBulkRedirectsDelete.map((r) => r.domains.join(', '))}
          confirmLabel={t('proxy.bulk.deleteConfirm', {
            count: confirmBulkRedirectsDelete.length,
          })}
          confirmVariant="danger"
          busy={busy}
          onConfirm={() => handleBulkRedirectsAction('delete', confirmBulkRedirectsDelete)}
          onClose={() => setConfirmBulkRedirectsDelete(null)}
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
