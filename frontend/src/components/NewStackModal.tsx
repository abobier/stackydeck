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
  User,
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

export interface ParsedWizardService {
  name: string;
  container_name: string;
  image: string;
  restart: string;
  run_as_host_user?: boolean;
  attach_proxy_net: boolean;
  extra_networks: string[];
  ports: PortMapping[];
  volumes: VolumeMapping[];
  env: EnvVar[];
  command: string;
  depends_on: string[];
  has_complex_depends_on: boolean;
  extra_yaml: string;
}

export interface ParsedWizardCompose {
  services: ParsedWizardService[];
  extra_networks_yaml: string;
  extra_top_level_yaml: string;
  warnings: string[];
}

export interface EditStackInitial {
  name: string;
  composeYaml: string;
  envContent: string;
  parsed: ParsedWizardCompose;
}

export interface WizardService {
  name: string;
  containerName: string;
  image: string;
  restart: 'unless-stopped' | 'always' | 'on-failure' | 'no';
  runAsHostUser: boolean;
  attachProxyNet: boolean;
  extraNetworks: string[];
  ports: PortMapping[];
  volumes: VolumeMapping[];
  env: EnvVar[];
  command: string;
  dependsOn: string[];
  hasComplexDependsOn?: boolean;
  extraYaml?: string;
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
        containerName: '',
        image: 'nginx:alpine',
        restart: 'unless-stopped',
        runAsHostUser: false,
        attachProxyNet: true,
        extraNetworks: [],
        ports: [],
        volumes: [{ source: './html', target: '/usr/share/nginx/html', readonly: true }],
        env: [
          { key: 'TZ', value: '${TZ}' },
          { key: 'PUID', value: '${PUID}' },
          { key: 'PGID', value: '${PGID}' },
        ],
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
        containerName: '',
        image: 'louislam/uptime-kuma:1',
        restart: 'unless-stopped',
        runAsHostUser: false,
        attachProxyNet: true,
        extraNetworks: [],
        ports: [],
        volumes: [{ source: './data', target: '/app/data', readonly: false }],
        env: [
          { key: 'TZ', value: '${TZ}' },
          { key: 'PUID', value: '${PUID}' },
          { key: 'PGID', value: '${PGID}' },
        ],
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
        containerName: '',
        image: 'docker.n8n.io/n8nio/n8n:latest',
        restart: 'unless-stopped',
        runAsHostUser: false,
        attachProxyNet: true,
        extraNetworks: [],
        ports: [],
        volumes: [{ source: './n8n_data', target: '/home/node/.n8n', readonly: false }],
        env: [
          { key: 'TZ', value: '${TZ}' },
          { key: 'PUID', value: '${PUID}' },
          { key: 'PGID', value: '${PGID}' },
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
        containerName: '',
        image: 'postgres:16-alpine',
        restart: 'unless-stopped',
        runAsHostUser: false,
        attachProxyNet: false,
        extraNetworks: [],
        ports: [{ host: '127.0.0.1:5432', container: '5432' }],
        volumes: [{ source: './pgdata', target: '/var/lib/postgresql/data', readonly: false }],
        env: [
          { key: 'TZ', value: '${TZ}' },
          { key: 'PUID', value: '${PUID}' },
          { key: 'PGID', value: '${PGID}' },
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
        containerName: '',
        image: 'wordpress:latest',
        restart: 'unless-stopped',
        runAsHostUser: false,
        attachProxyNet: true,
        extraNetworks: [],
        ports: [],
        volumes: [{ source: './wp_html', target: '/var/www/html', readonly: false }],
        env: [
          { key: 'TZ', value: '${TZ}' },
          { key: 'PUID', value: '${PUID}' },
          { key: 'PGID', value: '${PGID}' },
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
        containerName: '',
        image: 'mariadb:11',
        restart: 'unless-stopped',
        runAsHostUser: false,
        attachProxyNet: false,
        extraNetworks: [],
        ports: [],
        volumes: [{ source: './db_data', target: '/var/lib/mysql', readonly: false }],
        env: [
          { key: 'TZ', value: '${TZ}' },
          { key: 'PUID', value: '${PUID}' },
          { key: 'PGID', value: '${PGID}' },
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

export function createEmptyService(index: number): WizardService {
  const defaultName = index === 0 ? 'app' : `service-${index + 1}`;
  return {
    name: defaultName,
    containerName: defaultName,
    image: index === 0 ? 'nginx:alpine' : '',
    restart: 'unless-stopped',
    runAsHostUser: false,
    attachProxyNet: true,
    extraNetworks: [],
    ports: [],
    volumes: [],
    env: [
      { key: 'TZ', value: '${TZ}' },
      { key: 'PUID', value: '${PUID}' },
      { key: 'PGID', value: '${PGID}' },
    ],
    command: '',
    dependsOn: [],
  };
}

export function renameWizardService(
  services: WizardService[],
  idx: number,
  newName: string
): WizardService[] {
  const oldName = services[idx]?.name;
  return services.map((s, i) => {
    if (i === idx) {
      const shouldSyncContainer = !s.containerName.trim() || s.containerName === oldName;
      return {
        ...s,
        name: newName,
        containerName: shouldSyncContainer ? newName : s.containerName,
      };
    }
    if (oldName && s.dependsOn.includes(oldName)) {
      return {
        ...s,
        dependsOn: s.dependsOn.map((d) => (d === oldName ? newName : d)),
      };
    }
    return s;
  });
}

function normalizeRestartPolicy(raw: string): WizardService['restart'] {
  if (raw === 'always' || raw === 'on-failure' || raw === 'no' || raw === 'unless-stopped') {
    return raw;
  }
  return 'no';
}

export function toWizardServices(parsed: ParsedWizardCompose): WizardService[] {
  if (!parsed.services || parsed.services.length === 0) {
    return [createEmptyService(0)];
  }
  return parsed.services.map((s) => ({
    name: s.name || 'app',
    containerName: s.container_name || '',
    image: s.image || '',
    restart: normalizeRestartPolicy(s.restart),
    runAsHostUser: Boolean(s.run_as_host_user),
    attachProxyNet: Boolean(s.attach_proxy_net),
    extraNetworks: Array.isArray(s.extra_networks) ? [...s.extra_networks] : [],
    ports: (s.ports ?? []).map((p) => ({ host: p.host ?? '', container: p.container ?? '' })),
    volumes: (s.volumes ?? []).map((v) => ({
      source: v.source ?? '',
      target: v.target ?? '',
      readonly: Boolean(v.readonly),
    })),
    env: (s.env ?? []).map((e) => ({ key: e.key ?? '', value: e.value ?? '' })),
    command: s.command ?? '',
    dependsOn: Array.isArray(s.depends_on) ? [...s.depends_on] : [],
    hasComplexDependsOn: Boolean(s.has_complex_depends_on),
    extraYaml: s.extra_yaml || '',
  }));
}

function indentBlock(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return text
    .split(/\r?\n/)
    .map((line) => (line.trim().length > 0 ? `${pad}${line}` : ''))
    .join('\n');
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

export function generateComposeYaml(
  services: WizardService[],
  stackName: string,
  options?: { isEdit?: boolean; extraNetworksYaml?: string; extraTopLevelYaml?: string }
): string {
  const lines: string[] = ['services:'];
  let usesProxyNet = false;

  for (const svc of services) {
    const svcName = (svc.name.trim() || 'app').replace(/[^a-zA-Z0-9_-]/g, '-');
    lines.push(`  ${svcName}:`);
    const explicitContainer = svc.containerName.trim();
    const containerName = explicitContainer
      ? explicitContainer
      : options?.isEdit
        ? null
        : getProxyContainerName(services, svc, stackName);
    if (containerName) {
      lines.push(`    container_name: ${yamlScalar(containerName)}`);
    }
    const img = svc.image.trim();
    if (img || !options?.isEdit) {
      lines.push(`    image: ${yamlScalar(img || 'nginx:alpine')}`);
    }
    lines.push(`    restart: ${svc.restart}`);

    if (svc.runAsHostUser && !/^user\s*:/m.test(svc.extraYaml ?? '')) {
      lines.push('    user: "${UID}:${GID}"');
    }

    if (svc.command.trim()) {
      lines.push(`    command: ${yamlScalar(svc.command.trim())}`);
    }

    const validPorts = svc.ports.filter((p) => p.container.trim());
    if (validPorts.length > 0) {
      lines.push('    ports:');
      for (const p of validPorts) {
        const spec = p.host.trim()
          ? `${p.host.trim()}:${p.container.trim()}`
          : p.container.trim();
        lines.push(`      - ${JSON.stringify(spec)}`);
      }
    }

    const validVolumes = svc.volumes.filter((v) => v.target.trim());
    if (validVolumes.length > 0) {
      lines.push('    volumes:');
      for (const v of validVolumes) {
        const suffix = v.readonly ? ':ro' : '';
        const spec = v.source.trim()
          ? `${v.source.trim()}:${v.target.trim()}${suffix}`
          : `${v.target.trim()}${suffix}`;
        lines.push(`      - ${yamlScalar(spec)}`);
      }
    }

    const validEnv = svc.env.filter((e) => e.key.trim());
    if (validEnv.length > 0) {
      lines.push('    environment:');
      for (const e of validEnv) {
        lines.push(`      - ${yamlScalar(`${e.key.trim()}=${e.value}`)}`);
      }
    }

    if (!svc.hasComplexDependsOn) {
      const validDeps = svc.dependsOn.filter((d) => d && d !== svcName);
      if (validDeps.length > 0) {
        lines.push('    depends_on:');
        for (const d of validDeps) {
          lines.push(`      - ${d}`);
        }
      }
    }

    const extraNets = (svc.extraNetworks ?? []).map((n) => n.trim()).filter(Boolean);
    if (svc.attachProxyNet || extraNets.length > 0) {
      const nets: string[] = ['default'];
      if (svc.attachProxyNet) {
        usesProxyNet = true;
        nets.push('stackydeck-net');
      }
      for (const net of extraNets) {
        if (!nets.includes(net)) {
          nets.push(net);
        }
      }
      lines.push('    networks:');
      for (const net of nets) {
        lines.push(`      - ${net}`);
      }
    }

    if (svc.extraYaml && svc.extraYaml.trim()) {
      lines.push(indentBlock(svc.extraYaml.trimEnd(), 4));
    }
  }

  const extraNetsYaml = (options?.extraNetworksYaml ?? '').trimEnd();
  if (usesProxyNet || extraNetsYaml) {
    lines.push('');
    lines.push('networks:');
    if (usesProxyNet) {
      lines.push('  stackydeck-net:');
      lines.push('    external: true');
    }
    if (extraNetsYaml) {
      lines.push(indentBlock(extraNetsYaml, 2));
    }
  }

  const extraTopYaml = (options?.extraTopLevelYaml ?? '').trimEnd();
  if (extraTopYaml) {
    lines.push('');
    lines.push(extraTopYaml);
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

export function parsePortSpec(raw: string): { port: number; hostPort?: string } | null {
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

export function extractComposePortOptions(yamlText: string): DetectedPortOption[] {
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
    const targetHost =
      svc.containerName.trim() || getProxyContainerName(services, svc, stackName) || svcName;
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
  editStack?: EditStackInitial;
  onClose: () => void;
  onCreated?: (
    stackName: string,
    deployed: boolean,
    proxyDomain?: string,
    proxyWarning?: string,
    output?: string
  ) => void;
  onSaved?: (stackName: string, deployed: boolean, output?: string) => void;
  onApplyToEditor?: (yaml: string, env: string) => void;
}

export default function NewStackModal({
  initialMode = 'wizard',
  baseDomain,
  editStack,
  onClose,
  onCreated,
  onSaved,
  onApplyToEditor,
}: NewStackModalProps) {
  const { t } = useI18n();
  const isEdit = Boolean(editStack);
  const [mode, setMode] = useState<NewStackMode>(isEdit ? 'wizard' : initialMode);
  const [stackName, setStackName] = useState(editStack?.name ?? '');
  const [composeYaml, setComposeYaml] = useState(editStack?.composeYaml ?? DEFAULT_YAML);
  const [envContent, setEnvContent] = useState(editStack?.envContent ?? '');
  const [extraNetworksYaml] = useState(editStack?.parsed.extra_networks_yaml ?? '');
  const [extraTopLevelYaml] = useState(editStack?.parsed.extra_top_level_yaml ?? '');
  const [importWarnings] = useState<string[]>(editStack?.parsed.warnings ?? []);

  // Auto Nginx proxy state
  const [createProxy, setCreateProxy] = useState(!isEdit);
  const [proxyDomain, setProxyDomain] = useState('');
  const [domainTouched, setDomainTouched] = useState(false);
  const [proxyPort, setProxyPort] = useState('80');
  const [portTouched, setPortTouched] = useState(false);
  const [customPortMode, setCustomPortMode] = useState(false);
  const [selectedPortKey, setSelectedPortKey] = useState('');
  const [proxyTarget, setProxyTarget] = useState('');
  const [targetTouched, setTargetTouched] = useState(false);
  const [proxyWebsockets, setProxyWebsockets] = useState(false);

  // Wizard state
  const [wizardServices, setWizardServices] = useState<WizardService[]>(() =>
    editStack ? toWizardServices(editStack.parsed) : [createEmptyService(0)]
  );
  const [activeServiceIdx, setActiveServiceIdx] = useState(0);

  // Docker run converter state
  const [dockerRunInput, setDockerRunInput] = useState('');
  const [convertWarnings, setConvertWarnings] = useState<string[]>([]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generatedYaml = useMemo(
    () =>
      generateComposeYaml(wizardServices, stackName, {
        isEdit,
        extraNetworksYaml,
        extraTopLevelYaml,
      }),
    [wizardServices, stackName, isEdit, extraNetworksYaml, extraTopLevelYaml]
  );

  const hasPreservedYaml =
    isEdit &&
    (wizardServices.some((s) => Boolean(s.extraYaml?.trim())) ||
      Boolean(extraNetworksYaml.trim()) ||
      Boolean(extraTopLevelYaml.trim()));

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
    return (
      primary.containerName.trim() ||
      getProxyContainerName(wizardServices, primary, stackName) ||
      primary.name ||
      ''
    );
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

  const handleServiceNameChange = (idx: number, newName: string) => {
    setWizardServices((prev) => renameWizardService(prev, idx, newName));
  };

  const handleRemoveService = (idx: number) => {
    setWizardServices((prev) => {
      const removedName = prev[idx]?.name;
      return prev
        .filter((_, i) => i !== idx)
        .map((s) =>
          removedName && s.dependsOn.includes(removedName)
            ? { ...s, dependsOn: s.dependsOn.filter((d) => d !== removedName) }
            : s
        );
    });
    setActiveServiceIdx((prevIdx) => {
      if (prevIdx > idx) return prevIdx - 1;
      if (prevIdx === idx) return Math.max(0, idx - 1);
      return prevIdx;
    });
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
        containerName: s.containerName || s.name,
        extraNetworks: [...s.extraNetworks],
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
    if (
      mode === 'wizard' &&
      wizardServices.some(
        (s) => !s.image.trim() && !(isEdit && /^build\s*:/m.test(s.extraYaml ?? ''))
      )
    ) {
      setError(t('newStack.errImageRequired'));
      return;
    }

    setBusy(true);
    setError(null);

    if (isEdit) {
      try {
        await apiRequest(`/api/stacks/${encodeURIComponent(finalName)}`, {
          method: 'PUT',
          body: JSON.stringify({
            compose_yaml: finalYaml,
            env_content: envContent,
          }),
        });
        let output: string | undefined;
        if (deploy) {
          const res = await apiRequest<{ ok: boolean; output: string }>(
            `/api/stacks/${encodeURIComponent(finalName)}/action`,
            {
              method: 'POST',
              body: JSON.stringify({ action: 'up' }),
            }
          );
          output = res.output;
        }
        onSaved?.(finalName, deploy, output);
      } catch (e: any) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
      return;
    }

    const resolvedTarget = proxyTarget.trim() || suggestedProxyTarget;
    const parsedPort = Number(proxyPort);

    try {
      const res = await apiRequest<{
        ok: boolean;
        name: string;
        output?: string;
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
      onCreated?.(
        finalName,
        deploy,
        res.proxy_host?.domains?.[0],
        res.proxy_warning ?? undefined,
        res.output || undefined
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-0 sm:p-4">
      <div className="flex h-[100dvh] w-full flex-col overflow-hidden rounded-none border-0 border-slate-700 bg-slate-900 shadow-2xl sm:h-auto sm:max-h-[92vh] sm:max-w-4xl sm:rounded-xl sm:border">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3 sm:px-5 sm:py-4">
          <div>
            <h3 className="text-base font-semibold text-white">
              {isEdit ? t('editStack.title', { name: stackName }) : t('newStack.title')}
            </h3>
            <p className="text-xs text-slate-400">
              {isEdit ? t('editStack.subtitle') : t('newStack.subtitle')}
            </p>
          </div>
          <button
            type="button"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* 3 Mode Selector Tabs (create mode only) */}
        {!isEdit && (
          <div className="grid shrink-0 grid-cols-3 gap-2 border-b border-slate-800 bg-slate-950/50 p-3">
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
        )}

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
          {error && (
            <div className="whitespace-pre-wrap rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
              {error}
            </div>
          )}

          {isEdit && importWarnings.length > 0 && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300">
              {t('editStack.warningsTitle', { warnings: importWarnings.join(' • ') })}
            </div>
          )}

          {hasPreservedYaml && (
            <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-2.5 text-xs text-sky-200">
              {t('editStack.preservedHint')}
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
                    title={t('newStack.tooltip.paste')}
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
                <p className="mt-1 text-[11px] text-slate-400">{t('stacks.composeEnvTip')}</p>
              </div>
            </div>
          )}

          {/* MODE 1: Guided Wizard */}
          {mode === 'wizard' && (
            <div className="space-y-4">
              {!isEdit && (
                <>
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
                          title={t('newStack.tooltip.preset', { name: t(p.labelKey) })}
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
                </>
              )}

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
                    <button
                      type="button"
                      title={t('newStack.tooltip.selectService', {
                        name: s.name || `service-${idx + 1}`,
                      })}
                      onClick={() => setActiveServiceIdx(idx)}
                    >
                      {s.name || `service-${idx + 1}`}
                    </button>
                    {wizardServices.length > 1 && (
                      <button
                        type="button"
                        title={t('newStack.tooltip.removeService')}
                        aria-label={t('newStack.tooltip.removeService')}
                        onClick={() => handleRemoveService(idx)}
                        className="text-slate-400 hover:text-rose-400"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                ))}
                <button
                  type="button"
                  title={t('newStack.addService')}
                  onClick={() => {
                    const nextIdx = wizardServices.length;
                    setWizardServices((prev) => {
                      const inheritedNetworks = Array.from(
                        new Set(prev.flatMap((s) => s.extraNetworks ?? []).filter(Boolean))
                      );
                      return [
                        ...prev,
                        { ...createEmptyService(nextIdx), extraNetworks: inheritedNetworks },
                      ];
                    });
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
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <div>
                        <label className="mb-1 block text-xs text-slate-400">
                          {t('newStack.serviceName')}
                        </label>
                        <input
                          value={activeService.name}
                          onChange={(e) =>
                            handleServiceNameChange(activeServiceIdx, e.target.value)
                          }
                          placeholder="app"
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs text-slate-400">
                          {t('newStack.containerName')}
                        </label>
                        <input
                          value={activeService.containerName}
                          onChange={(e) =>
                            updateService(activeServiceIdx, { containerName: e.target.value })
                          }
                          placeholder={activeService.name || 'app'}
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white"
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

                    <label
                      title={t('newStack.runAsHostUserHint')}
                      className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 text-xs text-slate-200"
                    >
                      <input
                        type="checkbox"
                        checked={activeService.runAsHostUser}
                        onChange={(e) =>
                          updateService(activeServiceIdx, {
                            runAsHostUser: e.target.checked,
                          })
                        }
                      />
                      <User className="h-3.5 w-3.5 text-sky-400" />
                      <span>{t('newStack.runAsHostUser')}</span>
                    </label>

                    {/* Ports */}
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label className="text-xs text-slate-400">
                          {t('newStack.portsLabel')}
                        </label>
                        <button
                          type="button"
                          title={t('newStack.addPort')}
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
                              title={t('common.delete')}
                              aria-label={t('common.delete')}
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
                          title={t('newStack.addVolume')}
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
                              title={t('common.delete')}
                              aria-label={t('common.delete')}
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
                          title={t('newStack.addEnv')}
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
                              title={t('common.delete')}
                              aria-label={t('common.delete')}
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
                          {activeService.hasComplexDependsOn ? (
                            <p className="pt-1 text-[11px] text-sky-300/80">
                              {t('editStack.complexDependsOnHint')}
                            </p>
                          ) : (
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
                          )}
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
                        title={isEdit ? t('editStack.applyToYaml') : t('newStack.editAsYaml')}
                        onClick={() => {
                          if (isEdit && onApplyToEditor) {
                            onApplyToEditor(generatedYaml, envContent);
                          } else {
                            setComposeYaml(generatedYaml);
                            setMode('yaml');
                          }
                        }}
                        className="inline-flex items-center gap-1 text-[11px] text-sky-400 hover:underline"
                      >
                        {isEdit ? t('editStack.applyToYaml') : t('newStack.editAsYaml')}
                        <ArrowRight className="h-3 w-3" />
                      </button>
                    </div>
                    <pre className="max-h-56 flex-1 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-emerald-300 lg:max-h-none">
                      {generatedYaml}
                    </pre>
                    {(isEdit || envContent) && (
                      <div className="mt-2">
                        <label className="mb-1 block text-[11px] text-slate-400">
                          {t('newStack.associatedEnv')}
                        </label>
                        <textarea
                          value={envContent}
                          onChange={(e) => setEnvContent(e.target.value)}
                          placeholder="KEY=value"
                          rows={3}
                          spellCheck={false}
                          className="w-full rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] text-slate-200"
                        />
                        <p className="mt-1 text-[10px] text-slate-400">
                          {t('stacks.composeEnvTip')}
                        </p>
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
                  title={t('newStack.convertBtn')}
                  onClick={handleConvertRun}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-2 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                >
                  <Wand2 className="h-3.5 w-3.5" />
                  {t('newStack.convertBtn')}
                </button>
              </div>
            </div>
          )}

          {/* Auto-create Nginx Proxy Host (create mode only) */}
          {!isEdit && mode !== 'docker-run' && (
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
        <div className="pb-safe flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-800 px-4 py-3 sm:px-5 sm:py-3.5">
          <button
            type="button"
            title={t('common.cancel')}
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
                title={t('newStack.saveOnly')}
                onClick={() => handleSubmit(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                {t('newStack.saveOnly')}
              </button>
              <button
                type="button"
                disabled={busy}
                title={isEdit ? t('editStack.saveAndDeploy') : t('newStack.createAndDeploy')}
                onClick={() => handleSubmit(true)}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {busy
                  ? isEdit
                    ? t('editStack.saving')
                    : t('newStack.deploying')
                  : isEdit
                    ? t('editStack.saveAndDeploy')
                    : t('newStack.createAndDeploy')}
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
      title={`${title} — ${subtitle}`}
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
