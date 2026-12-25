import { describe, expect, it } from 'vitest';
import {
  createEmptyService,
  extractComposePortOptions,
  generateComposeYaml,
  parsePortSpec,
  renameWizardService,
  toWizardServices,
  type WizardService,
} from './components/NewStackModal';

describe('compose wizard helpers', () => {
  it('initializes default services with TZ, PUID, and PGID variables', () => {
    const svc = createEmptyService(0);
    expect(svc.env).toEqual([
      { key: 'TZ', value: '${TZ}' },
      { key: 'PUID', value: '${PUID}' },
      { key: 'PGID', value: '${PGID}' },
    ]);
    const yaml = generateComposeYaml([svc], 'demo');
    expect(yaml).toContain('TZ=${TZ}');
    expect(yaml).toContain('PUID=${PUID}');
    expect(yaml).toContain('PGID=${PGID}');
  });
  it('parses short port specs with optional host mapping and protocol', () => {
    expect(parsePortSpec('127.0.0.1:8080:80/tcp')).toEqual({ port: 80, hostPort: '8080' });
    expect(parsePortSpec('"3001"')).toEqual({ port: 3001, hostPort: undefined });
    expect(parsePortSpec('not-a-port')).toBeNull();
  });

  it('extracts and prioritizes exposed ports from Compose YAML', () => {
    const yaml = `
services:
  db:
    image: postgres:16
    expose:
      - "5432"
  web:
    container_name: my-web
    image: nginx:alpine
    ports:
      - "127.0.0.1:8080:80"
      - target: 8443
        published: 9443
    networks:
      - stackydeck-net
`;
    const opts = extractComposePortOptions(yaml);
    expect(opts).toHaveLength(3);
    expect(opts[0]).toMatchObject({ targetHost: 'my-web', port: 80, onProxyNet: true });
    expect(opts[1]).toMatchObject({ targetHost: 'my-web', port: 8443, onProxyNet: true });
    expect(opts[2]).toMatchObject({ targetHost: 'db', port: 5432, source: 'expose' });
  });

  it('generates create-mode YAML with auto container_name and stackydeck-net', () => {
    const services: WizardService[] = [
      {
        name: 'app',
        containerName: '',
        image: 'louislam/uptime-kuma:1',
        restart: 'unless-stopped',
        runAsHostUser: false,
        attachProxyNet: true,
        extraNetworks: [],
        ports: [],
        volumes: [{ source: './data', target: '/app/data', readonly: false }],
        env: [{ key: 'TZ', value: '${TZ}' }],
        command: '',
        dependsOn: [],
      },
    ];
    const yaml = generateComposeYaml(services, 'uptime-kuma');
    expect(yaml).toContain('container_name: uptime-kuma');
    expect(yaml).toContain('image: "louislam/uptime-kuma:1"');
    expect(yaml).toContain('- stackydeck-net');
    expect(yaml).toContain('networks:\n  stackydeck-net:\n    external: true');
    expect(yaml).not.toContain('user:');
  });

  it('emits optional user: "${UID}:${GID}" only when runAsHostUser is enabled', () => {
    const svc = createEmptyService(0);
    expect(svc.runAsHostUser).toBe(false);
    expect(generateComposeYaml([svc], 'demo')).not.toContain('user:');

    const yamlWithHostUser = generateComposeYaml([{ ...svc, runAsHostUser: true }], 'demo');
    expect(yamlWithHostUser).toContain('    user: "${UID}:${GID}"');

    const roundTripped = toWizardServices({
      services: [
        {
          name: 'app',
          container_name: '',
          image: 'nginx:alpine',
          restart: 'unless-stopped',
          run_as_host_user: true,
          attach_proxy_net: true,
          extra_networks: [],
          ports: [],
          volumes: [],
          env: [],
          command: '',
          depends_on: [],
          has_complex_depends_on: false,
          extra_yaml: '',
        },
      ],
      extra_networks_yaml: '',
      extra_top_level_yaml: '',
      warnings: [],
    });
    expect(roundTripped[0].runAsHostUser).toBe(true);
    expect(generateComposeYaml(roundTripped, 'demo', { isEdit: true })).toContain(
      '    user: "${UID}:${GID}"'
    );
  });

  it('preserves advanced YAML, custom networks, volumes, and build-only services in edit mode', () => {
    const services = toWizardServices({
      services: [
        {
          name: 'api',
          container_name: 'custom-api',
          image: '',
          restart: 'always',
          attach_proxy_net: true,
          extra_networks: ['backend-net'],
          ports: [{ host: '', container: '8000' }],
          volumes: [{ source: 'api_vol', target: '/data', readonly: true }],
          env: [{ key: 'MODE', value: 'prod' }],
          command: 'python app.py',
          depends_on: [],
          has_complex_depends_on: true,
          extra_yaml: 'build: .\ndepends_on:\n  db:\n    condition: service_healthy\nhealthcheck:\n  test: ["CMD", "true"]',
        },
      ],
      extra_networks_yaml: 'backend-net:\n  driver: bridge',
      extra_top_level_yaml: 'volumes:\n  api_vol:',
      warnings: [],
    });

    const yaml = generateComposeYaml(services, 'demo', {
      isEdit: true,
      extraNetworksYaml: 'backend-net:\n  driver: bridge',
      extraTopLevelYaml: 'volumes:\n  api_vol:',
    });

    expect(yaml).toContain('container_name: custom-api');
    expect(yaml).not.toContain('image:');
    expect(yaml).toContain('    build: .');
    expect(yaml).toContain('    healthcheck:');
    expect(yaml).toContain('      - backend-net');
    // Exactly one top-level networks: block
    expect(yaml.match(/^networks:$/gm)).toHaveLength(1);
    expect(yaml).toContain('  backend-net:\n    driver: bridge');
    expect(yaml).toContain('\nvolumes:\n  api_vol:');
  });

  it('includes default and stackydeck-net networks on newly added services', () => {
    const first = createEmptyService(0);
    const second = createEmptyService(1);
    expect(second.attachProxyNet).toBe(true);

    const yaml = generateComposeYaml([first, second], 'demo');
    expect(yaml.match(/    networks:\n      - default\n      - stackydeck-net/g)).toHaveLength(2);
    expect(yaml.match(/^networks:$/gm)).toHaveLength(1);
    expect(yaml).toContain('networks:\n  stackydeck-net:\n    external: true');
  });

  it('defaults containerName to service name and syncs edits unless customized', () => {
    const first = createEmptyService(0);
    const second = createEmptyService(1);
    expect(first.name).toBe('app');
    expect(first.containerName).toBe('app');
    expect(second.name).toBe('service-2');
    expect(second.containerName).toBe('service-2');

    // Syncs containerName and dependsOn when renaming a service
    let list: WizardService[] = [
      { ...first, dependsOn: ['service-2'] },
      second,
    ];
    list = renameWizardService(list, 1, 'db');
    expect(list[1].name).toBe('db');
    expect(list[1].containerName).toBe('db');
    expect(list[0].dependsOn).toEqual(['db']);

    // Clearing name and typing a new one keeps containerName synced
    list = renameWizardService(list, 1, '');
    expect(list[1].containerName).toBe('');
    list = renameWizardService(list, 1, 'postgres');
    expect(list[1].containerName).toBe('postgres');

    // Preserves manually customized containerName
    list = [list[0], { ...list[1], containerName: 'custom-pg' }];
    list = renameWizardService(list, 1, 'database');
    expect(list[1].name).toBe('database');
    expect(list[1].containerName).toBe('custom-pg');

    // Emits container_name matching the synced service name
    const syncedYaml = generateComposeYaml([renameWizardService([first], 0, 'my-web')[0]], 'demo');
    expect(syncedYaml).toContain('  my-web:\n    container_name: my-web');
  });
});
