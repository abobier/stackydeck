export type StackAction = 'up' | 'down' | 'restart' | 'update';

export type StackRmiMode = 'none' | 'local' | 'all';

export interface StackUpOptions {
  remove_orphans: boolean;
  force_recreate: boolean;
  no_recreate: boolean;
  build: boolean;
  pull_always: boolean;
}

export interface StackDownOptions {
  remove_orphans: boolean;
  volumes: boolean;
  rmi: StackRmiMode;
}

export type StackActionOptions = Partial<StackUpOptions & StackDownOptions>;

export const DEFAULT_UP_OPTIONS: StackUpOptions = {
  remove_orphans: true,
  force_recreate: false,
  no_recreate: false,
  build: false,
  pull_always: false,
};

export const DEFAULT_DOWN_OPTIONS: StackDownOptions = {
  remove_orphans: true,
  volumes: false,
  rmi: 'none',
};

export function buildComposeCommandPreview(
  action: StackAction,
  options?: StackActionOptions
): string {
  const removeOrphans = options?.remove_orphans ?? true;

  if (action === 'up') {
    const args = ['up', '-d'];
    if (removeOrphans) args.push('--remove-orphans');
    if (options?.force_recreate) args.push('--force-recreate');
    if (options?.no_recreate) args.push('--no-recreate');
    if (options?.build) args.push('--build');
    if (options?.pull_always) args.push('--pull', 'always');
    return `docker compose ${args.join(' ')}`;
  }

  if (action === 'down') {
    const args = ['down'];
    if (removeOrphans) args.push('--remove-orphans');
    if (options?.volumes) args.push('--volumes');
    if (options?.rmi === 'local' || options?.rmi === 'all') {
      args.push('--rmi', options.rmi);
    }
    return `docker compose ${args.join(' ')}`;
  }

  if (action === 'restart') {
    return 'docker compose restart';
  }

  return 'docker compose pull && docker compose up -d --remove-orphans';
}

export const DEFAULT_STACK_LOGS_REFRESH_SECS = 10;

export const STACK_LOGS_REFRESH_PRESETS = [5, 10, 15, 30, 60, 0] as const;

export function normalizeLogsRefreshSecs(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (Number.isInteger(n) && (n === 0 || (n >= 2 && n <= 300))) {
    return n;
  }
  return DEFAULT_STACK_LOGS_REFRESH_SECS;
}

export function resolveSelectedStackName(
  current: string | null,
  stacks: ReadonlyArray<{ name: string }>
): string | null {
  if (current && stacks.some((s) => s.name === current)) {
    return current;
  }
  return stacks[0]?.name ?? null;
}
