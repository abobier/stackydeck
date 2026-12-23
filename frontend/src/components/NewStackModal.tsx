import React, { useEffect, useMemo, useState } from 'react';
import {
  ClipboardPaste,
  FileCode2,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
  X,
  ArrowRight,
  Globe,
  Network,
} from 'lucide-react';
import { apiRequest } from '../api';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/en';

export type NewStackMode = 'yaml' | 'wizard' | 'docker-run';

interface PortMapping {
  host: string;
  container: string;
}

interface VolumeMapping {
  source: string;
  target: string;
  readonly: boolean;
}

interface EnvVar {
  key: string;
  value: string;
}

interface WizardService {
  name: string;
  image: string;
  restart: 'unless-stopped' | 'always' | 'on-failure' | 'no';
  attachProxyNet: boolean;
  ports: PortMapping[];
  volumes: VolumeMapping[];
  env: EnvVar[];
  command: string;
  dependsOn: string[];
}

interface Preset {
  labelKey: TranslationKey;
  stackName: string;
  services: WizardService[];
  envContent?: string;
  defaultPort?: number;
  enableProxy?: boolean;
}

const DEFAULT_YAML = `services:
  app:
    image: nginx:alpine
    restart: unless-stopped
    networks:
      - stackydeck-net

networks:
  stackydeck-net:
    external: true
`;

const PRESETS: Preset[] = [
  {
    labelKey: 'newStack.preset.simpleWeb',
    stackName: 'my-app',
    defaultPort: 80,
    enableProxy: true,
    services: [
      {
        name: 'app',
        image: 'nginx:alpine',
        restart: 'unless-stopped',
        attachProxyNet: true,
        ports: [],
        volumes: [{ source: './html', target: '/usr/share/nginx/html', readonly: true }],
        env: [{ key: 'TZ', value: '${TZ}' }],
        command: '',
        dependsOn: [],
      },
    ],
  },
  {
    labelKey: 'newStack.preset.uptimeKuma',
    stackName: 'uptime-kuma',
    defaultPort: 3001,
    enableProxy: true,
    services: [
      {
        name: 'uptime-kuma',
        image: 'louislam/uptime-kuma:1',
        restart: 'unless-stopped',
        attachProxyNet: true,
        ports: [],
        volumes: [{ source: './data', target: '/app/data', readonly: false }],
        env: [{ key: 'TZ', value: '${TZ}' }],
        command: '',
        dependsOn: [],
      },
    ],
  },
  {
    labelKey: 'newStack.preset.n8n',
    stackName: 'n8n',
    defaultPort: 5678,
    enableProxy: true,
    services: [
      {
        name: 'n8n',
        image: 'docker.n8n.io/n8nio/n8n:latest',
        restart: 'unless-stopped',
        attachProxyNet: true,
        ports: [],
        volumes: [{ source: './n8n_data', target: '/home/node/.n8n', readonly: false }],
        env: [
          { key: 'TZ', value: '${TZ}' },
          { key: 'GENERIC_TIMEZONE', value: '${TZ}' },
          { key: 'N8N_HOST', value: 'n8n.yourdomain.com' },
          { key: 'N8N_PROTOCOL', value: 'https' },
          { key: 'WEBHOOK_URL', value: 'https://n8n.yourdomain.com/' },
        ],
        command: '',
        dependsOn: [],
      },
    ],
  },
  {
    labelKey: 'newStack.preset.postgres',
    stackName: 'postgres',
    defaultPort: 5432,
    enableProxy: false,
    services: [
      {
        name: 'db',
        image: 'postgres:16-alpine',
        restart: 'unless-stopped',
        attachProxyNet: false,
        ports: [{ host: '127.0.0.1:5432', container: '5432' }],
        volumes: [{ source: './pgdata', target: '/var/lib/postgresql/data', readonly: false }],
        env: [
          { key: 'POSTGRES_USER', value: '${POSTGRES_USER}' },
          { key: 'POSTGRES_PASSWORD', value: '${POSTGRES_PASSWORD}' },
          { key: 'POSTGRES_DB', value: '${POSTGRES_DB}' },
        ],
        command: '',
        dependsOn: [],
      },
    ],
    envContent: 'POSTGRES_USER=app\nPOSTGRES_PASSWORD=changeme_secret\nPOSTGRES_DB=appdb\n',
  },
  {
    labelKey: 'newStack.preset.wordpress',
    stackName: 'wordpress',
    defaultPort: 80,
    enableProxy: true,
    services: [
      {
        name: 'wordpress',
        image: 'wordpress:latest',
        restart: 'unless-stopped',
        attachProxyNet: true,
        ports: [],
        volumes: [{ source: './wp_html', target: '/var/www/html', readonly: false }],
        env: [
          { key: 'WORDPRESS_DB_HOST', value: 'db' },
          { key: 'WORDPRESS_DB_USER', value: '${DB_USER}' },
          { key: 'WORDPRESS_DB_PASSWORD', value: '${DB_PASSWORD}' },
          { key: 'WORDPRESS_DB_NAME', value: '${DB_NAME}' },
        ],
        command: '',
        dependsOn: ['db'],
      },
      {
        name: 'db',
        image: 'mariadb:11',
        restart: 'unless-stopped',
        attachProxyNet: false,
        ports: [],
        volumes: [{ source: './db_data', target: '/var/lib/mysql', readonly: false }],
        env: [
          { key: 'MARIADB_ROOT_PASSWORD', value: '${DB_ROOT_PASSWORD}' },
          { key: 'MARIADB_DATABASE', value: '${DB_NAME}' },
          { key: 'MARIADB_USER', value: '${DB_USER}' },
          { key: 'MARIADB_PASSWORD', value: '${DB_PASSWORD}' },
        ],
        command: '',
        dependsOn: [],
      },
    ],
    envContent:
      'DB_ROOT_PASSWORD=root_changeme\nDB_NAME=wordpress\nDB_USER=wpuser\nDB_PASSWORD=wp_changeme\n',
  },
];

function createEmptyService(index: number): WizardService {
  return {
    name: index === 0 ? 'app' : `service-${index + 1}`,
    image: index === 0 ? 'nginx:alpine' : '',
    restart: 'unless-stopped',
    attachProxyNet: index === 0,
    ports: [],
    volumes: [],
    env: [{ key: 'TZ', value: '${TZ}' }],
    command: '',
    dependsOn: [],
  };
}

function yamlScalar(value: string): string {
  if (
    value === '' ||
    /[:#${}[\],&*?|>!%@`"'\\]/.test(value) ||
    /^\s|\s$/.test(value) ||
    /^(true|false|yes|no|on|off|null|~|[+-]?[0-9]+(\.[0-9]+)?)$/i.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function sanitizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function getProxyContainerName(
  services: WizardService[],
  svc: WizardService,
  stackName: string
): string | null {
  if (!svc.attachProxyNet) return null;
  const slug = sanitizeSlug(stackName);
  if (!slug) return null;
  const proxiedCount = services.filter((s) => s.attachProxyNet).length;
  const svcSlug = sanitizeSlug(svc.name || 'app') || 'app';
  return proxiedCount === 1 ? slug : `${slug}-${svcSlug}`;
}

function generateComposeYaml(services: WizardService[], stackName: string): string {
  const lines: string[] = ['services:'];
  let usesProxyNet = false;

  for (const svc of services) {
    const svcName = (svc.name.trim() || 'app').replace(/[^a-zA-Z0-9_-]/g, '-');
    lines.push(`  ${svcName}:`);
    const containerName = getProxyContainerName(services, svc, stackName);
    if (containerName) {
      lines.push(`    container_name: ${containerName}`);
    }
    lines.push(`    image: ${yamlScalar(svc.image.trim() || 'nginx:alpine')}`);
    lines.push(`    restart: ${svc.restart}`);

    if (svc.command.trim()) {
      lines.push(`    command: ${yamlScalar(svc.command.trim())}`);
    }

    const validPorts = svc.ports.filter((p) => p.host.trim() && p.container.trim());
    if (validPorts.length > 0) {
      lines.push('    ports:');
      for (const p of validPorts) {
        lines.push(`      - ${JSON.stringify(`${p.host.trim()}:${p.container.trim()}`)}`);
      }
    }

    const validVolumes = svc.volumes.filter((v) => v.source.trim() && v.target.trim());
    if (validVolumes.length > 0) {
      lines.push('    volumes:');
      for (const v of validVolumes) {
        const suffix = v.readonly ? ':ro' : '';
        lines.push(`      - ${yamlScalar(`${v.source.trim()}:${v.target.trim()}${suffix}`)}`);
      }
    }

    const validEnv = svc.env.filter((e) => e.key.trim());
    if (validEnv.length > 0) {
      lines.push('    environment:');
      for (const e of validEnv) {
        lines.push(`      - ${yamlScalar(`${e.key.trim()}=${e.value}`)}`);
      }
    }

    const validDeps = svc.dependsOn.filter((d) => d && d !== svcName);
    if (validDeps.length > 0) {
      lines.push('    depends_on:');
      for (const d of validDeps) {
        lines.push(`      - ${d}`);
      }
    }

    if (svc.attachProxyNet) {
      usesProxyNet = true;
      lines.push('    networks:');
      lines.push('      - default');
      lines.push('      - stackydeck-net');
    }
  }

  if (usesProxyNet) {
    lines.push('');
    lines.push('networks:');
    lines.push('  stackydeck-net:');
    lines.push('    external: true');
  }

  return lines.join('\n') + '\n';
}

interface DetectedPortOption {
  key: string;
  service: string;
  targetHost: string;
  port: number;
  hostPort?: string;
  source: 'ports' | 'expose';
  onProxyNet: boolean;
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parsePortSpec(raw: string): { port: number; hostPort?: string } | null {
  const noComment = raw.split('#')[0].trim();
  const unquoted = unquoteYaml(noComment);
  if (!unquoted) return null;
  const withoutProto = unquoted.split('/')[0].trim();
  const segments = withoutProto.split(':');
  const containerPart = segments[segments.length - 1]?.trim() ?? '';
  const containerStart = containerPart.split('-')[0].trim();
  if (!/^\d+$/.test(containerStart)) return null;
  const port = Number(containerStart);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  let hostPort: string | undefined;
  if (segments.length >= 2) {
    const candidate = segments[segments.length - 2]?.trim() ?? '';
    if (/^\d+(-\d+)?$/.test(candidate)) {
      hostPort = candidate;
    }
  }
  return { port, hostPort };
}

function finalizePortOptions(raw: DetectedPortOption[]): DetectedPortOption[] {
  const dedup = new Map<string, DetectedPortOption>();
  for (const opt of raw) {
    const k = `${opt.targetHost.toLowerCase()}:${opt.port}`;
    const existing = dedup.get(k);
    if (!existing) {
      dedup.set(k, { ...opt, key: k });
    } else {
      if (existing.source === 'expose' && opt.source === 'ports') {
        dedup.set(k, {
          ...opt,
          key: k,
          onProxyNet: existing.onProxyNet || opt.onProxyNet,
        });
      } else {
        existing.onProxyNet = existing.onProxyNet || opt.onProxyNet;
        if (!existing.hostPort && opt.hostPort) {
          existing.hostPort = opt.hostPort;
        }
      }
    }
  }

  return Array.from(dedup.values()).sort((a, b) => {
    if (a.onProxyNet !== b.onProxyNet) return a.onProxyNet ? -1 : 1;
    if (a.source !== b.source) return a.source === 'ports' ? -1 : 1;
    return 0;
  });
}

function extractComposePortOptions(yamlText: string): DetectedPortOption[] {
  interface ParsedSvc {
    name: string;
    containerName?: string;
    onProxyNet: boolean;
    ports: { port: number; hostPort?: string; source: 'ports' | 'expose' }[];
  }

  const services: ParsedSvc[] = [];
  const lines = yamlText.split(/\r?\n/);

  let servicesIndent: number | null = null;
  let serviceIndent: number | null = null;
  let currentSvc: ParsedSvc | null = null;
  let currentSection: 'ports' | 'expose' | 'networks' | null = null;
  let sectionIndent = 0;
  let pendingLongPort: { target?: number; published?: string } | null = null;

  const flushLongPort = () => {
    if (currentSvc && pendingLongPort?.target && pendingLongPort.target >= 1 && pendingLongPort.target <= 65535) {
      currentSvc.ports.push({
        port: pendingLongPort.target,
        hostPort: pendingLongPort.published,
        source: 'ports',
      });
    }
    pendingLongPort = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.search(/\S/);
    if (indent < 0) continue;

    if (servicesIndent === null) {
      if (indent === 0 && /^services\s*:/.test(trimmed)) {
        servicesIndent = 0;
      }
      continue;
    }

    // Left top-level services block
    if (indent <= servicesIndent) {
      flushLongPort();
      break;
    }

    // Service name line
    if (serviceIndent === null || indent === serviceIndent) {
      const m = trimmed.match(/^([a-zA-Z0-9][a-zA-Z0-9_.-]*)\s*:\s*$/);
      if (m) {
        flushLongPort();
        serviceIndent = indent;
        currentSvc = { name: m[1], onProxyNet: false, ports: [] };
        services.push(currentSvc);
        currentSection = null;
        continue;
      }
    }

    if (!currentSvc || serviceIndent === null || indent <= serviceIndent) continue;

    // Inside a service section (ports / expose / networks)
    if (currentSection && indent > sectionIndent) {
      if (currentSection === 'networks') {
        if (/(?:^-\s*['"]?stackydeck-net['"]?\s*$|^['"]?stackydeck-net['"]?\s*:)/.test(trimmed)) {
          currentSvc.onProxyNet = true;
        }
        continue;
      }

      if (trimmed.startsWith('-')) {
        flushLongPort();
        const item = trimmed.slice(1).trim();
        if (currentSection === 'ports') {
          const targetMatch = item.match(/^target\s*:\s*['"]?(\d+)['"]?/);
          const pubMatch = item.match(/^published\s*:\s*['"]?(\d+(?:-\d+)?)['"]?/);
          if (targetMatch) {
            pendingLongPort = { target: Number(targetMatch[1]) };
          } else if (pubMatch) {
            pendingLongPort = { published: pubMatch[1] };
          } else {
            const parsed = parsePortSpec(item);
            if (parsed) {
              currentSvc.ports.push({ ...parsed, source: 'ports' });
            }
          }
        } else {
          const parsed = parsePortSpec(item);
          if (parsed) {
            currentSvc.ports.push({ port: parsed.port, source: 'expose' });
          }
        }
      } else if (currentSection === 'ports' && pendingLongPort) {
        const targetMatch = trimmed.match(/^target\s*:\s*['"]?(\d+)['"]?/);
        const pubMatch = trimmed.match(/^published\s*:\s*['"]?(\d+(?:-\d+)?)['"]?/);
        if (targetMatch) {
          pendingLongPort.target = Number(targetMatch[1]);
        } else if (pubMatch) {
          pendingLongPort.published = pubMatch[1];
        }
      }
      continue;
    }

    // Leaving current section
    if (currentSection && indent <= sectionIndent) {
      flushLongPort();
      currentSection = null;
    }

    // Direct property of service
    const cnMatch = trimmed.match(/^container_name\s*:\s*(.+)$/);
    if (cnMatch) {
      currentSvc.containerName = unquoteYaml(cnMatch[1].split('#')[0]);
      continue;
    }

    if (/^ports\s*:\s*$/.test(trimmed)) {
      currentSection = 'ports';
      sectionIndent = indent;
      continue;
    }
    if (/^expose\s*:\s*$/.test(trimmed)) {
      currentSection = 'expose';
      sectionIndent = indent;
      continue;
    }
    if (/^networks\s*:\s*(.*)$/.test(trimmed)) {
      const rest = trimmed.replace(/^networks\s*:\s*/, '');
      if (rest.includes('stackydeck-net')) {
        currentSvc.onProxyNet = true;
      } else if (!rest) {
        currentSection = 'networks';
        sectionIndent = indent;
      }
    }
  }

  flushLongPort();

  const out: DetectedPortOption[] = [];
  for (const svc of services) {
    const targetHost = svc.containerName || svc.name;
    for (const p of svc.ports) {
      out.push({
        key: `${targetHost.toLowerCase()}:${p.port}`,
        service: svc.name,
        targetHost,
        port: p.port,
        hostPort: p.hostPort,
        source: p.source,
        onProxyNet: svc.onProxyNet,
      });
    }
  }
  return finalizePortOptions(out);
}

function extractWizardPortOptions(
  services: WizardService[],
  stackName: string
): DetectedPortOption[] {
  const out: DetectedPortOption[] = [];
  for (const svc of services) {
    const svcName = (svc.name.trim() || 'app').replace(/[^a-zA-Z0-9_-]/g, '-');
    const targetHost = getProxyContainerName(services, svc, stackName) || svcName;
    for (const p of svc.ports) {
      const containerVal = p.container.trim();
      if (!containerVal) continue;
      const parsed = parsePortSpec(containerVal);
      if (!parsed) continue;
      const hostRaw = p.host.trim();
      const hostPort = hostRaw ? hostRaw.split(':').pop()?.trim() : undefined;
      out.push({
        key: `${targetHost.toLowerCase()}:${parsed.port}`,
        service: svcName,
        targetHost,
        port: parsed.port,
        hostPort: hostPort && /^\d+(-\d+)?$/.test(hostPort) ? hostPort : undefined,
        source: 'ports',
        onProxyNet: svc.attachProxyNet,
      });
    }
  }
  return finalizePortOptions(out);
}

interface NewStackModalProps {
  initialMode?: NewStackMode;
  baseDomain?: string;
  onClose: () => void;
  onCreated: (
    stackName: string,
    deployed: boolean,
    proxyDomain?: string,
    proxyWarning?: string
  ) => void;
}

export default function NewStackModal({
  initialMode = 'wizard',
  baseDomain,
  onClose,
  onCreated,
}: NewStackModalProps) {
  const { t } = useI18n();
  const [mode, setMode] = useState<NewStackMode>(initialMode);
  const [stackName, setStackName] = useState('');
  const [composeYaml, setComposeYaml] = useState(DEFAULT_YAML);
  const [envContent, setEnvContent] = useState('');

  // Auto Nginx proxy state
  const [createProxy, setCreateProxy] = useState(true);
  const [proxyDomain, setProxyDomain] = useState('');
  const [domainTouched, setDomainTouched] = useState(false);
  const [proxyPort, setProxyPort] = useState('80');
  const [portTouched, setPortTouched] = useState(false);
  const [customPortMode, setCustomPortMode] = useState(false);
  const [selectedPortKey, setSelectedPortKey] = useState('');
  const [proxyTarget, setProxyTarget] = useState('');
  const [targetTouched, setTargetTouched] = useState(false);
  const [proxyWebsockets, setProxyWebsockets] = useState(true);

  // Wizard state
  const [wizardServices, setWizardServices] = useState<WizardService[]>([
    createEmptyService(0),
  ]);
  const [activeServiceIdx, setActiveServiceIdx] = useState(0);

  // Docker run converter state
  const [dockerRunInput, setDockerRunInput] = useState('');
  const [convertWarnings, setConvertWarnings] = useState<string[]>([]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generatedYaml = useMemo(
    () => generateComposeYaml(wizardServices, stackName),
    [wizardServices, stackName]
  );

  const detectedPorts = useMemo(() => {
    if (mode === 'wizard') {
      const wiz = extractWizardPortOptions(wizardServices, stackName);
      return wiz.length > 0 ? wiz : extractComposePortOptions(generatedYaml);
    }
    if (mode === 'yaml') {
      return extractComposePortOptions(composeYaml);
    }
    return [] as DetectedPortOption[];
  }, [mode, wizardServices, stackName, generatedYaml, composeYaml]);

  useEffect(() => {
    if (detectedPorts.length === 0) {
      setSelectedPortKey('');
      setCustomPortMode(false);
      return;
    }

    if (detectedPorts.length === 1) {
      setCustomPortMode(false);
      setSelectedPortKey(detectedPorts[0].key);
      if (!portTouched) {
        setProxyPort(String(detectedPorts[0].port));
      }
      return;
    }

    if (!customPortMode) {
      const existing = detectedPorts.find((p) => p.key === selectedPortKey);
      if (!existing || !portTouched) {
        const first = detectedPorts[0];
        setSelectedPortKey(first.key);
        if (!portTouched) {
          setProxyPort(String(first.port));
        }
      }
    }
  }, [detectedPorts, portTouched, customPortMode, selectedPortKey]);

  const suggestedProxyTarget = useMemo(() => {
    if (mode === 'yaml') {
      const chosen = detectedPorts.find((p) => p.key === selectedPortKey) ?? detectedPorts[0];
      if (chosen) return chosen.targetHost;
      return '';
    }
    const primary = wizardServices.find((s) => s.attachProxyNet) ?? wizardServices[0];
    if (!primary) return '';
    return getProxyContainerName(wizardServices, primary, stackName) || primary.name || '';
  }, [mode, detectedPorts, selectedPortKey, wizardServices, stackName]);

  const activeService = wizardServices[activeServiceIdx] ?? wizardServices[0];

  const handleStackNameChange = (value: string) => {
    setStackName(value);
    if (!domainTouched && baseDomain) {
      const slug = sanitizeSlug(value);
      setProxyDomain(slug ? `${slug}.${baseDomain}` : '');
    }
  };

  const updateService = (idx: number, patch: Partial<WizardService>) => {
    setWizardServices((prev) =>
      prev.map((s, i) => (i === idx ? { ...s, ...patch } : s))
    );
  };

  const applyPreset = (preset: Preset) => {
    setStackName(preset.stackName);
    if (!domainTouched && baseDomain) {
      const slug = sanitizeSlug(preset.stackName);
      setProxyDomain(slug ? `${slug}.${baseDomain}` : '');
    }
    if (preset.defaultPort) {
      setProxyPort(String(preset.defaultPort));
    }
    setPortTouched(false);
    setTargetTouched(false);
    setCustomPortMode(false);
    setSelectedPortKey('');
    if (typeof preset.enableProxy === 'boolean') {
      setCreateProxy(preset.enableProxy);
    }
    setWizardServices(
      preset.services.map((s) => ({
        ...s,
        ports: s.ports.map((p) => ({ ...p })),
        volumes: s.volumes.map((v) => ({ ...v })),
        env: s.env.map((e) => ({ ...e })),
        dependsOn: [...s.dependsOn],
      }))
    );
    setEnvContent(preset.envContent ?? '');
    setActiveServiceIdx(0);
    setError(null);
  };

  const handlePasteYaml = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setComposeYaml(text);
        setPortTouched(false);
        setTargetTouched(false);
        setCustomPortMode(false);
        setSelectedPortKey('');
      }
    } catch {
      setError(t('newStack.clipboardError'));
    }
  };

  const handleConvertRun = async () => {
    setBusy(true);
    setError(null);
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
      handleStackNameChange(res.suggested_name);
      setComposeYaml(res.compose_yaml);
      setPortTouched(false);
      setTargetTouched(false);
      setCustomPortMode(false);
      setSelectedPortKey('');
      setConvertWarnings(res.warnings);
      setMode('yaml');
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (deploy: boolean) => {
    const finalYaml = mode === 'wizard' ? generatedYaml : composeYaml;
    const finalName = stackName.trim();
    if (!finalName) {
      setError(t('newStack.errNameRequired'));
      return;
    }
    if (mode === 'wizard' && wizardServices.some((s) => !s.image.trim())) {
      setError(t('newStack.errImageRequired'));
      return;
    }

    const resolvedTarget = proxyTarget.trim() || suggestedProxyTarget;
    const parsedPort = Number(proxyPort);

    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        name: string;
        proxy_host?: { domains?: string[] } | null;
        proxy_warning?: string | null;
      }>('/api/stacks', {
        method: 'POST',
        body: JSON.stringify({
          name: finalName,
          compose_yaml: finalYaml,
          env_content: envContent,
          deploy,
          proxy: {
            enabled: createProxy,
            domain: proxyDomain.trim() || undefined,
            forward_host: resolvedTarget || undefined,
            forward_port: parsedPort > 0 && parsedPort <= 65535 ? parsedPort : undefined,
            websockets: proxyWebsockets,
          },
        }),
      });
      onCreated(
        finalName,
        deploy,
        res.proxy_host?.domains?.[0],
        res.proxy_warning ?? undefined
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-0 sm:p-4">
      <div className="flex h-[100dvh] w-full flex-col rounded-none border-0 border-slate-700 bg-slate-900 shadow-2xl sm:h-auto sm:max-h-[92vh] sm:max-w-4xl sm:rounded-xl sm:border">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3 sm:px-5 sm:py-4">
          <div>
            <h3 className="text-base font-semibold text-white">{t('newStack.title')}</h3>
            <p className="text-xs text-slate-400">{t('newStack.subtitle')}</p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* 3 Mode Selector Tabs (Guided Wizard is default) */}
        <div className="grid grid-cols-3 gap-2 border-b border-slate-800 bg-slate-950/50 p-3">
          <ModeCard
            active={mode === 'wizard'}
            onClick={() => {
              setMode('wizard');
              setError(null);
            }}
            icon={<Sparkles className="h-4 w-4 text-emerald-400" />}
            title={t('newStack.mode.wizard.title')}
            subtitle={t('newStack.mode.wizard.subtitle')}
            badge={t('newStack.mode.wizard.badge')}
          />
          <ModeCard
            active={mode === 'yaml'}
            onClick={() => {
              setMode('yaml');
              setError(null);
            }}
            icon={<FileCode2 className="h-4 w-4 text-sky-400" />}
            title={t('newStack.mode.yaml.title')}
            subtitle={t('newStack.mode.yaml.subtitle')}
          />
          <ModeCard
            active={mode === 'docker-run'}
            onClick={() => {
              setMode('docker-run');
              setError(null);
            }}
            icon={<Wand2 className="h-4 w-4 text-amber-400" />}
            title={t('newStack.mode.dockerRun.title')}
            subtitle={t('newStack.mode.dockerRun.subtitle')}
          />
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
          {error && (
            <div className="whitespace-pre-wrap rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
              {error}
            </div>
          )}

          {convertWarnings.length > 0 && mode === 'yaml' && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300">
              {t('newStack.convertWarnings', { warnings: convertWarnings.join(' • ') })}
            </div>
          )}

          {/* MODE 3 (DEFAULT): Direct YAML */}
          {mode === 'yaml' && (
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  {t('newStack.stackName')}
                </label>
                <input
                  value={stackName}
                  onChange={(e) => handleStackNameChange(e.target.value)}
                  placeholder={t('newStack.stackNamePlaceholder')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-xs font-medium text-slate-300">compose.yaml</label>
                  <button
                    type="button"
                    onClick={handlePasteYaml}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-700"
                  >
                    <ClipboardPaste className="h-3 w-3" />
                    {t('newStack.paste')}
                  </button>
                </div>
                <textarea
                  value={composeYaml}
                  onChange={(e) => setComposeYaml(e.target.value)}
                  spellCheck={false}
                  rows={13}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  {t('newStack.envOptional')}
                </label>
                <textarea
                  value={envContent}
                  onChange={(e) => setEnvContent(e.target.value)}
                  spellCheck={false}
                  rows={3}
                  placeholder="TZ=UTC"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </div>
            </div>
          )}

          {/* MODE 1: Guided Wizard */}
          {mode === 'wizard' && (
            <div className="space-y-4">
              {/* Quick Presets */}
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-400">
                  {t('newStack.presets')}
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {PRESETS.map((p) => (
                    <button
                      key={p.labelKey}
                      type="button"
                      onClick={() => applyPreset(p)}
                      className="rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-xs text-slate-200 transition hover:border-emerald-500/50 hover:bg-slate-800"
                    >
                      {t(p.labelKey)}
                    </button>
                  ))}
                </div>
              </div>

              {/* Stack name */}
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  {t('newStack.stackName')}
                </label>
                <input
                  value={stackName}
                  onChange={(e) => handleStackNameChange(e.target.value)}
                  placeholder="uptime-kuma"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>

              {/* Services tabs */}
              <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-800 pb-2">
                {wizardServices.map((s, idx) => (
                  <div
                    key={idx}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${
                      activeServiceIdx === idx
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-700 bg-slate-800/60 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    <button type="button" onClick={() => setActiveServiceIdx(idx)}>
                      {s.name || `service-${idx + 1}`}
                    </button>
                    {wizardServices.length > 1 && (
                      <button
                        type="button"
                        onClick={() => {
                          setWizardServices((prev) => prev.filter((_, i) => i !== idx));
                          setActiveServiceIdx(0);
                        }}
                        className="text-slate-400 hover:text-rose-400"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    const nextIdx = wizardServices.length;
                    setWizardServices((prev) => [...prev, createEmptyService(nextIdx)]);
                    setActiveServiceIdx(nextIdx);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-dashed border-slate-700 px-2.5 py-1 text-xs text-slate-400 hover:border-slate-500 hover:text-slate-200"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t('newStack.addService')}
                </button>
              </div>

              {/* Active Service Form */}
              {activeService && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                  <div className="space-y-3 lg:col-span-7">
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="mb-1 block text-xs text-slate-400">
                          {t('newStack.serviceName')}
                        </label>
                        <input
                          value={activeService.name}
                          onChange={(e) =>
                            updateService(activeServiceIdx, { name: e.target.value })
                          }
                          placeholder="app"
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs text-slate-400">
                          {t('newStack.restartPolicy')}
                        </label>
                        <select
                          value={activeService.restart}
                          onChange={(e) =>
                            updateService(activeServiceIdx, {
                              restart: e.target.value as WizardService['restart'],
                            })
                          }
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                        >
                          <option value="unless-stopped">unless-stopped</option>
                          <option value="always">always</option>
                          <option value="on-failure">on-failure</option>
                          <option value="no">no</option>
                        </select>
                      </div>
                    </div>

                    <div>
                      <label className="mb-1 block text-xs text-slate-400">
                        {t('newStack.image')}
                      </label>
                      <input
                        value={activeService.image}
                        onChange={(e) =>
                          updateService(activeServiceIdx, { image: e.target.value })
                        }
                        placeholder={t('newStack.imagePlaceholder')}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white"
                      />
                    </div>

                    <label className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={activeService.attachProxyNet}
                        onChange={(e) =>
                          updateService(activeServiceIdx, {
                            attachProxyNet: e.target.checked,
                          })
                        }
                      />
                      <Network className="h-3.5 w-3.5 text-sky-400" />
                      <span>{t('newStack.attachProxyNet')}</span>
                    </label>

                    {/* Ports */}
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label className="text-xs text-slate-400">
                          {t('newStack.portsLabel')}
                        </label>
                        <button
                          type="button"
                          onClick={() =>
                            updateService(activeServiceIdx, {
                              ports: [
                                ...activeService.ports,
                                { host: '127.0.0.1:8080', container: '80' },
                              ],
                            })
                          }
                          className="text-[11px] text-sky-400 hover:underline"
                        >
                          {t('newStack.addPort')}
                        </button>
                      </div>
                      <div className="space-y-1.5">
                        {activeService.ports.map((p, pi) => (
                          <div key={pi} className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
                            <input
                              value={p.host}
                              onChange={(e) => {
                                const next = [...activeService.ports];
                                next[pi] = { ...p, host: e.target.value };
                                updateService(activeServiceIdx, { ports: next });
                              }}
                              placeholder="127.0.0.1:8080"
                              className="min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-white"
                            />
                            <span className="text-slate-500">:</span>
                            <input
                              value={p.container}
                              onChange={(e) => {
                                const next = [...activeService.ports];
                                next[pi] = { ...p, container: e.target.value };
                                updateService(activeServiceIdx, { ports: next });
                              }}
                              placeholder="80"
                              className="w-20 shrink-0 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-white sm:w-24"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                updateService(activeServiceIdx, {
                                  ports: activeService.ports.filter((_, i) => i !== pi),
                                })
                              }
                              className="p-1 text-slate-500 hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Volumes */}
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label className="text-xs text-slate-400">
                          {t('newStack.volumesLabel')}
                        </label>
                        <button
                          type="button"
                          onClick={() =>
                            updateService(activeServiceIdx, {
                              volumes: [
                                ...activeService.volumes,
                                { source: './data', target: '/data', readonly: false },
                              ],
                            })
                          }
                          className="text-[11px] text-sky-400 hover:underline"
                        >
                          {t('newStack.addVolume')}
                        </button>
                      </div>
                      <div className="space-y-1.5">
                        {activeService.volumes.map((v, vi) => (
                          <div key={vi} className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
                            <input
                              value={v.source}
                              onChange={(e) => {
                                const next = [...activeService.volumes];
                                next[vi] = { ...v, source: e.target.value };
                                updateService(activeServiceIdx, { volumes: next });
                              }}
                              placeholder="./data"
                              className="min-w-[100px] flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-white"
                            />
                            <span className="text-slate-500">:</span>
                            <input
                              value={v.target}
                              onChange={(e) => {
                                const next = [...activeService.volumes];
                                next[vi] = { ...v, target: e.target.value };
                                updateService(activeServiceIdx, { volumes: next });
                              }}
                              placeholder="/app/data"
                              className="min-w-[100px] flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-white"
                            />
                            <label className="flex items-center gap-1 text-[11px] text-slate-400">
                              <input
                                type="checkbox"
                                checked={v.readonly}
                                onChange={(e) => {
                                  const next = [...activeService.volumes];
                                  next[vi] = { ...v, readonly: e.target.checked };
                                  updateService(activeServiceIdx, { volumes: next });
                                }}
                              />
                              ro
                            </label>
                            <button
                              type="button"
                              onClick={() =>
                                updateService(activeServiceIdx, {
                                  volumes: activeService.volumes.filter((_, i) => i !== vi),
                                })
                              }
                              className="p-1 text-slate-500 hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Env vars */}
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label className="text-xs text-slate-400">
                          {t('newStack.envLabel')}
                        </label>
                        <button
                          type="button"
                          onClick={() =>
                            updateService(activeServiceIdx, {
                              env: [...activeService.env, { key: '', value: '' }],
                            })
                          }
                          className="text-[11px] text-sky-400 hover:underline"
                        >
                          {t('newStack.addEnv')}
                        </button>
                      </div>
                      <div className="space-y-1.5">
                        {activeService.env.map((ev, ei) => (
                          <div key={ei} className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
                            <input
                              value={ev.key}
                              onChange={(e) => {
                                const next = [...activeService.env];
                                next[ei] = { ...ev, key: e.target.value };
                                updateService(activeServiceIdx, { env: next });
                              }}
                              placeholder={t('newStack.envKeyPlaceholder')}
                              className="w-28 shrink-0 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-white sm:w-36"
                            />
                            <span className="text-slate-500">=</span>
                            <input
                              value={ev.value}
                              onChange={(e) => {
                                const next = [...activeService.env];
                                next[ei] = { ...ev, value: e.target.value };
                                updateService(activeServiceIdx, { env: next });
                              }}
                              placeholder={t('newStack.envValuePlaceholder')}
                              className="min-w-[100px] flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-white"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                updateService(activeServiceIdx, {
                                  env: activeService.env.filter((_, i) => i !== ei),
                                })
                              }
                              className="p-1 text-slate-500 hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Command & depends_on */}
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-xs text-slate-400">
                          {t('newStack.commandLabel')}
                        </label>
                        <input
                          value={activeService.command}
                          onChange={(e) =>
                            updateService(activeServiceIdx, { command: e.target.value })
                          }
                          placeholder={t('newStack.commandPlaceholder')}
                          className="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white"
                        />
                      </div>
                      {wizardServices.length > 1 && (
                        <div>
                          <label className="mb-1 block text-xs text-slate-400">
                            {t('newStack.dependsOn')}
                          </label>
                          <div className="flex flex-wrap gap-2 pt-1">
                            {wizardServices
                              .filter((_, i) => i !== activeServiceIdx)
                              .map((other) => {
                                const checked = activeService.dependsOn.includes(other.name);
                                return (
                                  <label
                                    key={other.name}
                                    className="flex items-center gap-1 text-xs text-slate-300"
                                  >
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={(e) => {
                                        const next = e.target.checked
                                          ? [...activeService.dependsOn, other.name]
                                          : activeService.dependsOn.filter(
                                              (d) => d !== other.name
                                            );
                                        updateService(activeServiceIdx, { dependsOn: next });
                                      }}
                                    />
                                    {other.name}
                                  </label>
                                );
                              })}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Live YAML Preview */}
                  <div className="flex flex-col lg:col-span-5">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-xs font-medium text-slate-400">
                        {t('newStack.yamlPreview')}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setComposeYaml(generatedYaml);
                          setMode('yaml');
                        }}
                        className="inline-flex items-center gap-1 text-[11px] text-sky-400 hover:underline"
                      >
                        {t('newStack.editAsYaml')}
                        <ArrowRight className="h-3 w-3" />
                      </button>
                    </div>
                    <pre className="max-h-56 flex-1 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-emerald-300 lg:max-h-none">
                      {generatedYaml}
                    </pre>
                    {envContent && (
                      <div className="mt-2">
                        <label className="mb-1 block text-[11px] text-slate-400">
                          {t('newStack.associatedEnv')}
                        </label>
                        <textarea
                          value={envContent}
                          onChange={(e) => setEnvContent(e.target.value)}
                          rows={3}
                          spellCheck={false}
                          className="w-full rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] text-slate-200"
                        />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* MODE 2: Convert from docker run */}
          {mode === 'docker-run' && (
            <div className="space-y-3">
              <p className="text-xs text-slate-300">{t('newStack.dockerRunDesc')}</p>
              <textarea
                value={dockerRunInput}
                onChange={(e) => setDockerRunInput(e.target.value)}
                spellCheck={false}
                rows={9}
                placeholder={`docker run -d \\\n  --name uptime-kuma \\\n  --restart unless-stopped \\\n  -v ./data:/app/data \\\n  -e TZ=UTC \\\n  --network stackydeck-net \\\n  louislam/uptime-kuma:1`}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 focus:border-amber-500 focus:outline-none"
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busy || !dockerRunInput.trim()}
                  onClick={handleConvertRun}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-2 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                >
                  <Wand2 className="h-3.5 w-3.5" />
                  {t('newStack.convertBtn')}
                </button>
              </div>
            </div>
          )}

          {/* Auto-create Nginx Proxy Host */}
          {mode !== 'docker-run' && (
            <div className="space-y-3 rounded-xl border border-sky-500/25 bg-sky-500/5 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-xs font-semibold text-sky-200">
                  <input
                    type="checkbox"
                    checked={createProxy}
                    onChange={(e) => setCreateProxy(e.target.checked)}
                  />
                  <Globe className="h-3.5 w-3.5 text-sky-400" />
                  <span>{t('newStack.proxy.enable')}</span>
                </label>
                <span className="text-[10px] font-medium uppercase tracking-wide text-sky-400/80">
                  {t('newStack.proxy.title')}
                </span>
              </div>

              {createProxy && (
                <div className="space-y-2.5">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                    <div className={detectedPorts.length > 1 ? 'sm:col-span-5' : 'sm:col-span-6'}>
                      <label className="mb-1 block text-[11px] text-slate-400">
                        {t('newStack.proxy.domain')}
                      </label>
                      <input
                        value={proxyDomain}
                        onChange={(e) => {
                          setDomainTouched(true);
                          setProxyDomain(e.target.value);
                        }}
                        placeholder={
                          baseDomain
                            ? `${sanitizeSlug(stackName) || 'app'}.${baseDomain}`
                            : t('newStack.proxy.domainPlaceholder')
                        }
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                      />
                    </div>
                    <div className={detectedPorts.length > 1 ? 'sm:col-span-3' : 'sm:col-span-4'}>
                      <label className="mb-1 block text-[11px] text-slate-400">
                        {t('newStack.proxy.targetHost')}
                      </label>
                      <input
                        value={proxyTarget}
                        onChange={(e) => {
                          setTargetTouched(true);
                          setProxyTarget(e.target.value);
                        }}
                        placeholder={suggestedProxyTarget || sanitizeSlug(stackName) || 'app'}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                      />
                    </div>
                    <div className={detectedPorts.length > 1 ? 'sm:col-span-4' : 'sm:col-span-2'}>
                      <label className="mb-1 block text-[11px] text-slate-400">
                        {t('newStack.proxy.port')}
                      </label>
                      {detectedPorts.length > 1 ? (
                        <div className="space-y-1.5">
                          <select
                            value={customPortMode ? '__custom__' : selectedPortKey || detectedPorts[0].key}
                            onChange={(e) => {
                              const val = e.target.value;
                              if (val === '__custom__') {
                                setCustomPortMode(true);
                                setPortTouched(true);
                                return;
                              }
                              const opt = detectedPorts.find((p) => p.key === val);
                              if (!opt) return;
                              setCustomPortMode(false);
                              setSelectedPortKey(opt.key);
                              setPortTouched(true);
                              setProxyPort(String(opt.port));
                              if (!targetTouched) {
                                setProxyTarget(opt.targetHost);
                              }
                            }}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                          >
                            {detectedPorts.map((opt) => {
                              const hostInfo =
                                opt.hostPort && opt.hostPort !== String(opt.port)
                                  ? ` · host ${opt.hostPort}`
                                  : '';
                              return (
                                <option key={opt.key} value={opt.key}>
                                  {opt.port} ({opt.targetHost}{hostInfo})
                                </option>
                              );
                            })}
                            <option value="__custom__">{t('newStack.proxy.customPort')}</option>
                          </select>
                          {customPortMode && (
                            <input
                              type="number"
                              min={1}
                              max={65535}
                              value={proxyPort}
                              onChange={(e) => {
                                setPortTouched(true);
                                setProxyPort(e.target.value);
                              }}
                              placeholder="80"
                              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                            />
                          )}
                        </div>
                      ) : (
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          value={proxyPort}
                          onChange={(e) => {
                            setPortTouched(true);
                            setProxyPort(e.target.value);
                          }}
                          placeholder="80"
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                        />
                      )}
                    </div>
                  </div>
                  {detectedPorts.length > 0 && (
                    <div className="text-[10px] text-sky-300/80">
                      {detectedPorts.length > 1
                        ? t('newStack.proxy.detectedPortsCount', { count: detectedPorts.length })
                        : t('newStack.proxy.detectedPortSingle', {
                            port: `${detectedPorts[0].port} (${detectedPorts[0].targetHost})`,
                          })}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={proxyWebsockets}
                        onChange={(e) => setProxyWebsockets(e.target.checked)}
                      />
                      {t('newStack.proxy.websockets')}
                    </label>
                    <span>{t('newStack.proxy.hint')}</span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="pb-safe flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 px-4 py-3 sm:px-5 sm:py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 px-3.5 py-2 text-xs text-slate-300 hover:bg-slate-800"
          >
            {t('common.cancel')}
          </button>

          {mode !== 'docker-run' && (
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => handleSubmit(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                {t('newStack.saveOnly')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => handleSubmit(true)}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy ? t('newStack.deploying') : t('newStack.createAndDeploy')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ModeCard({
  active,
  onClick,
  icon,
  title,
  subtitle,
  badge,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  badge?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex flex-col items-start rounded-lg border p-2.5 text-left transition ${
        active
          ? 'border-sky-500/60 bg-sky-500/10 ring-1 ring-sky-500/30'
          : 'border-slate-800 bg-slate-900/60 hover:border-slate-700 hover:bg-slate-800/70'
      }`}
    >
      <div className="flex w-full items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
          {icon}
          <span>{title}</span>
        </div>
        {badge && (
          <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
            {badge}
          </span>
        )}
      </div>
      <span className="mt-0.5 hidden text-[11px] text-slate-400 sm:block">{subtitle}</span>
    </button>
  );
}
