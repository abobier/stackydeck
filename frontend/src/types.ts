export interface AuthStatus {
  initialized: boolean;
  authenticated: boolean;
  username: string | null;
  role?: 'superadmin' | 'admin' | 'user' | string | null;
  must_change_password?: boolean;
  default_username?: string | null;
  base_domain?: string | null;
  ssl_email?: string | null;
  version?: string;
  is_prerelease?: boolean;
  homepage_mode?: boolean;
  homepage_require_auth?: boolean;
  homepage_server_name?: string | null;
  homepage_deck_url?: string | null;
  homepage_url?: string | null;
  login_hostname?: string | null;
  default_page?: string;
  app_categories?: string[];
  not_found_mode?: boolean;
  not_found_title?: string | null;
  not_found_message?: string | null;
  not_found_apps_url?: string | null;
}

export interface UserAccount {
  id: number;
  username: string;
  role: 'superadmin' | 'admin' | 'user' | string;
  must_change_password: boolean;
  created_at: number;
}

export interface HostInfo {
  hostname: string;
  ip?: string | null;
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

export interface ContainerUpdateStatus {
  container_id: string;
  image: string;
  status: 'update_available' | 'up_to_date' | 'unknown' | string;
  update_available: boolean;
  local_digest?: string | null;
  remote_digest?: string | null;
  error?: string | null;
}

export interface ContainerUpdatesResponse {
  checked_at: number;
  updates_available: number;
  items: Record<string, ContainerUpdateStatus>;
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

export type AutheliaPolicy = 'none' | 'one_factor' | 'two_factor';
export type AutheliaAccess = 'all' | 'admins';

export interface AutheliaStatus {
  enabled: boolean;
  domain: string | null;
  url: string | null;
  ssl_active: boolean;
  default_policy: 'one_factor' | 'two_factor';
  container_running: boolean;
  container_status: string;
  protected_hosts_count: number;
  warning: string | null;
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
  fail2ban_enabled?: boolean;
  authelia_policy?: AutheliaPolicy;
  authelia_access?: AutheliaAccess;
  authelia_bypass_paths?: string;
  cert_exists: boolean;
  is_protected?: boolean;
  created_at: number;
  updated_at: number;
}

export interface ProxyFail2banInfo {
  log_dir_mounted: boolean;
  log_file_exists: boolean;
  log_file_path: string;
  fail2ban_detected: boolean;
  enabled_hosts_count: number;
}

export interface RedirectHost {
  id: number;
  domains: string[];
  forward_scheme: 'https' | 'http' | '$scheme' | string;
  forward_domain: string;
  http_code: number;
  preserve_path: boolean;
  ssl_enabled: boolean;
  force_ssl: boolean;
  custom_nginx: string;
  enabled: boolean;
  ssl_email: string;
  cert_exists: boolean;
  created_at: number;
  updated_at: number;
}

export interface UpdateInfo {
  current_version: string;
  current_is_prerelease?: boolean;
  latest_version: string | null;
  latest_is_prerelease?: boolean;
  include_prereleases?: boolean;
  update_available: boolean;
  release_url: string | null;
  release_name: string | null;
  published_at: string | null;
  checked_at: number;
  error: string | null;
}

export interface RollbackCandidate {
  version: string;
  tag_name: string;
  is_prerelease: boolean;
  release_url: string;
  published_at: string | null;
}

export interface RollbackVersionsResponse {
  current_version: string;
  current_is_prerelease: boolean;
  minor_line: string | null;
  versions: RollbackCandidate[];
  error: string | null;
}

export type StorageMode = 'unified' | 'separate';
export type Fallback404Mode = '444' | '404' | 'redirect' | 'html';

export interface DetectedEnvDefaults {
  tz: string;
  puid: number;
  pgid: number;
  uid: number;
  gid: number;
  stacks_dir: string;
  configs_dir: string | null;
  data_dir: string | null;
  base_domain: string | null;
}

export interface AppSettings {
  server_name: string;
  detected_hostname: string;
  detected_os: string;
  login_show_hostname?: boolean;
  default_page?: string;
  app_categories?: string[];
  base_domain: string;
  effective_base_domain: string | null;
  ssl_email: string;
  effective_ssl_email: string | null;
  metrics_retention_hours: number;
  stack_logs_refresh_secs: number;
  include_prereleases?: boolean;
  homepage_enabled?: boolean;
  homepage_domain?: string;
  effective_homepage_domain?: string | null;
  homepage_require_auth?: boolean;
  homepage_ssl_active?: boolean;
  homepage_url?: string | null;
  homepage_proxy_warning?: string | null;
  fallback_404_mode?: Fallback404Mode;
  fallback_404_use_subdomain?: boolean;
  fallback_404_html?: string;
  fallback_404_enabled?: boolean;
  fallback_404_url?: string;
  fallback_404_domain?: string | null;
  fallback_404_ssl_active?: boolean;
  fallback_404_effective_target?: string | null;
  fallback_404_title?: string;
  fallback_404_message?: string;
  fallback_404_warning?: string | null;
  base_domain_migration?: BaseDomainMigrationInfo | null;
  pending_domain_migrations?: BaseDomainMigrationInfo[];
  new_admin_url?: string | null;
  app_version: string;
  github_repo: string;
  storage_mode: StorageMode;
  stacks_dir: string;
  mounted_stacks_root: string;
  stacks_dir_mounted: boolean;
  configs_dir: string;
  data_dir: string;
  global_env: string;
  detected_env: DetectedEnvDefaults;
  security_management_enabled?: boolean;
  security_protected_ports?: string;
  security_f2b_bantime?: string;
  security_f2b_findtime?: string;
  security_f2b_maxretry?: number;
  security_f2b_ignoreip?: string;
  authelia_enabled?: boolean;
  authelia_domain?: string;
  effective_authelia_domain?: string | null;
  authelia_default_policy?: 'one_factor' | 'two_factor';
  authelia_ssl_active?: boolean;
  authelia_url?: string | null;
  authelia_warning?: string | null;
}

export interface DomainMigrationCandidate {
  host_id: number;
  forward_target: string;
  old_domains: string[];
  new_domains: string[];
  had_ssl: boolean;
}

export interface BaseDomainMigrationInfo {
  old_base_domain: string;
  new_base_domain: string;
  protected_updated: DomainMigrationCandidate[];
  protected_pending?: DomainMigrationCandidate[];
  app_candidates: DomainMigrationCandidate[];
}

export interface MigrateBaseDomainResponse {
  ok: boolean;
  migrated_count: number;
  ssl_succeeded: number;
  ssl_failed: number;
  new_admin_url?: string | null;
  output: string;
}

export interface Fail2banJail {
  name: string;
  currently_banned: number;
  bans_24h: number;
  failed_24h: number;
  total_banned: number;
}

export interface Fail2banEvent {
  jail: string;
  ip: string;
  action: string;
  ts: string;
}

export interface Fail2banStats {
  available: boolean;
  running: boolean;
  currently_banned: number;
  bans_24h: number;
  failed_24h: number;
  total_banned: number;
  jails: Fail2banJail[];
  recent_bans: Fail2banEvent[];
}

export interface FirewallRule {
  action: string;
  proto: string;
  port: string;
  direction: string;
  source: string;
  comment: string | null;
  ipv4: boolean;
  ipv6: boolean;
}

export interface PortCount {
  port: string;
  count: number;
}

export interface IpCount {
  ip: string;
  count: number;
}

export interface FirewallBlockEvent {
  ts: string;
  src_ip: string;
  proto: string;
  dst_port: string;
}

export interface FirewallDefaultPolicies {
  incoming: string;
  outgoing: string;
  routed: string;
}

export interface FirewallStats {
  available: boolean;
  enabled: boolean;
  log_level: string | null;
  default_policies?: FirewallDefaultPolicies;
  rules_count: number;
  rules: FirewallRule[];
  logs_available: boolean;
  blocked_24h: number;
  blocked_sample: number;
  top_ports: PortCount[];
  top_ips: IpCount[];
  recent_blocks: FirewallBlockEvent[];
}

export interface SecurityStats {
  mounts_ready: boolean;
  collected_at: number;
  fail2ban: Fail2banStats;
  firewall: FirewallStats;
}

export interface SecurityDefaults {
  f2b_bantime: string;
  f2b_findtime: string;
  f2b_maxretry: number;
  f2b_ignoreip: string;
}

export interface Fail2banLiveJail {
  name: string;
  enabled: boolean;
  currently_failed: number;
  total_failed: number;
  currently_banned: number;
  total_banned: number;
  banned_ips: string[];
  file_list: string[];
  maxretry: number | null;
  findtime: string | null;
  bantime: string | null;
  ignoreip: string[];
}

export interface Fail2banLiveConfig {
  installed: boolean;
  running: boolean;
  jails: Fail2banLiveJail[];
}

export interface UfwNumberedRule {
  num: number;
  to: string;
  action: string;
  from: string;
  comment: string | null;
  ipv6: boolean;
  is_protected: boolean;
}

export interface UfwLiveConfig {
  installed: boolean;
  enabled: boolean;
  log_level: string | null;
  default_policies: FirewallDefaultPolicies;
  rules: UfwNumberedRule[];
}

export interface SecurityLiveConfig {
  host_exec_available: boolean;
  management_enabled: boolean;
  protected_ports: number[];
  nginx_log_mounted: boolean;
  proxy_jail_configured: boolean;
  defaults: SecurityDefaults;
  fail2ban: Fail2banLiveConfig;
  firewall: UfwLiveConfig;
  error: string | null;
}

export interface HostDistroInfo {
  id: string;
  name: string;
  version: string;
  family: string;
  package_manager: string;
  update_command: string;
}

export interface SystemPackageUpdate {
  name: string;
  current_version: string;
  available_version: string;
  architecture: string | null;
  repository: string | null;
  is_security: boolean;
}

export interface HostUpdatesResponse {
  available: boolean;
  source: string;
  distro: HostDistroInfo;
  total_updates: number;
  security_updates: number;
  reboot_required: boolean;
  cache_updated_at: number | null;
  checked_at: number;
  packages: SystemPackageUpdate[];
  note: string | null;
}

export interface AppTile {
  tile_key: string;
  display_name: string;
  default_name: string;
  description: string;
  url: string | null;
  default_url: string | null;
  custom_url: string;
  ssl_active: boolean;
  domain: string | null;
  icon_url: string;
  icon_name: string;
  accent: string;
  category: string;
  stack_name: string | null;
  proxy_host_id: number | null;
  status: 'running' | 'partial' | 'stopped' | 'inactive' | string | null;
  running_containers: number;
  total_containers: number;
  hidden: boolean;
  admin_only?: boolean;
  sort_order: number;
  is_custom: boolean;
  customized: boolean;
  created_at?: number;
}

export type BackupScheduleMode = 'hourly' | 'daily' | 'weekly' | 'cron';

export interface BackupRecord {
  id: number;
  stack_name: string;
  filename: string;
  file_path: string;
  size_bytes: number;
  trigger_type: 'manual' | 'scheduled' | string;
  status: 'ok' | 'error' | string;
  error_message: string;
  created_at: number;
}

export interface BackupScheduleConfig {
  enabled: boolean;
  mode: BackupScheduleMode;
  hour: number;
  minute: number;
  weekday: number;
  cron_expression: string;
  retention_count: number;
  selected_stacks: string[];
  backup_dir: string;
  effective_backup_dir: string;
}

export interface BackupsOverviewResponse {
  running: boolean;
  effective_backup_dir: string;
  total_size_bytes: number;
  full_total_size_bytes: number;
  exports_total_size_bytes: number;
  next_run_at: number | null;
  schedule: BackupScheduleConfig;
  records: BackupRecord[];
  full_records: BackupRecord[];
  export_records: BackupRecord[];
}

export interface ImportInspectResponse {
  token: string;
  detected_stack: string;
  exists: boolean;
  file_count: number;
  size_bytes: number;
  has_compose_file: boolean;
}

export interface BulkContainerActionResponse {
  ok: boolean;
  action: 'start' | 'stop' | 'restart' | 'update' | 'delete' | string;
  command: string;
  succeeded: string[];
  skipped: string[];
  errors: string[];
  output: string;
}

export interface BulkStackActionResponse {
  ok: boolean;
  action: 'up' | 'down' | 'restart' | 'update' | 'delete' | string;
  command: string;
  succeeded: string[];
  errors: string[];
  output: string;
}

export interface ExportBatchResponse {
  ok: boolean;
  records: BackupRecord[];
  errors: string[];
}

export interface BulkDeleteBackupsResponse {
  ok: boolean;
  deleted_count: number;
  deleted_ids: number[];
  missing_ids: number[];
}

export interface BulkProxyActionResponse {
  ok: boolean;
  action: 'enable' | 'disable' | 'delete' | string;
  count: number;
  errors: string[];
}
