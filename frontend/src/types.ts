export interface AuthStatus {
  initialized: boolean;
  authenticated: boolean;
  username: string | null;
  must_change_password?: boolean;
  default_username?: string | null;
  base_domain?: string | null;
  ssl_email?: string | null;
  version?: string;
}

export interface HostInfo {
  hostname: string;
  os: string;
  kernel: string;
  cpu_cores: number;
  uptime_secs: number;
}

export interface MetricsSnapshot {
  ts: number;
  cpu_percent: number;
  mem_used_bytes: number;
  mem_total_bytes: number;
  swap_used_bytes: number;
  swap_total_bytes: number;
  disk_used_bytes: number;
  disk_total_bytes: number;
  net_rx_bps: number;
  net_tx_bps: number;
  load_1: number;
  load_5: number;
  load_15: number;
  host: HostInfo;
}

export interface MetricsPoint {
  ts: number;
  cpu_percent: number;
  mem_used_bytes: number;
  mem_total_bytes: number;
  swap_used_bytes: number;
  swap_total_bytes: number;
  disk_used_bytes: number;
  disk_total_bytes: number;
  net_rx_bps: number;
  net_tx_bps: number;
  load_1: number;
}

export interface ContainerPort {
  ip?: string;
  private_port: number;
  public_port?: number;
  proto: string;
}

export interface ContainerStatsSummary {
  cpu_percent: number;
  mem_used_bytes: number;
  mem_limit_bytes: number;
  mem_percent: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
}

export interface ContainerInfo {
  id: string;
  short_id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created: number;
  stack?: string;
  service?: string;
  ports: ContainerPort[];
  networks: string[];
  stats?: ContainerStatsSummary;
  is_system?: boolean;
}

export interface StackSummary {
  name: string;
  path: string;
  compose_file: string;
  status: 'running' | 'partial' | 'stopped' | 'inactive' | string;
  running_containers: number;
  total_containers: number;
}

export interface StackDetail {
  name: string;
  compose_file: string;
  compose_yaml: string;
  env_content: string;
  status: string;
  running_containers: number;
  total_containers: number;
}

export interface ProxyHost {
  id: number;
  domains: string[];
  scheme: string;
  forward_host: string;
  forward_port: number;
  ssl_enabled: boolean;
  force_ssl: boolean;
  websockets: boolean;
  client_max_body_size: string;
  custom_nginx: string;
  enabled: boolean;
  ssl_email: string;
  cert_exists: boolean;
  is_protected?: boolean;
  created_at: number;
  updated_at: number;
}

export interface UpdateInfo {
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  release_url: string | null;
  release_name: string | null;
  published_at: string | null;
  checked_at: number;
  error: string | null;
}

export interface DetectedEnvDefaults {
  tz: string;
  puid: number;
  pgid: number;
  uid: number;
  gid: number;
  stacks_dir: string;
  configs_dir: string;
  data_dir: string;
  base_domain: string | null;
}

export interface AppSettings {
  server_name: string;
  detected_hostname: string;
  detected_os: string;
  base_domain: string;
  effective_base_domain: string | null;
  ssl_email: string;
  effective_ssl_email: string | null;
  metrics_retention_hours: number;
  app_version: string;
  github_repo: string;
  stacks_dir: string;
  mounted_stacks_root: string;
  stacks_dir_mounted: boolean;
  configs_dir: string;
  data_dir: string;
  global_env: string;
  detected_env: DetectedEnvDefaults;
}
