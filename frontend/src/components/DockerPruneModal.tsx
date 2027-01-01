import { AlertTriangle, Trash2, X } from 'lucide-react';
import { useI18n } from '../i18n';

export interface PruneOptionsState {
  containers: boolean;
  images: boolean;
  all_unused_images: boolean;
  volumes: boolean;
  networks: boolean;
}

export interface PruneResponse {
  ok: boolean;
  stack?: string;
  command: string;
  containers_deleted: number;
  images_deleted: number;
  volumes_deleted: number;
  networks_deleted: number;
  space_reclaimed_bytes: number;
  output: string;
}

export const DEFAULT_PRUNE_OPTIONS: PruneOptionsState = {
  containers: true,
  images: true,
  all_unused_images: true,
  volumes: false,
  networks: false,
};

function buildSingleStackPruneCommand(opts: PruneOptionsState, stackName: string): string {
  const parts: string[] = [];
  if (opts.containers) {
    parts.push(`docker container prune -f --filter label=com.docker.compose.project=${stackName}`);
  }
  if (opts.images) {
    parts.push(
      opts.all_unused_images
        ? `docker image prune -a -f # stack:${stackName}`
        : `docker image prune -f # stack:${stackName}`
    );
  }
  if (opts.volumes) {
    parts.push(`docker volume prune -a -f --filter label=com.docker.compose.project=${stackName}`);
  }
  if (opts.networks) {
    parts.push(`docker network prune -f --filter label=com.docker.compose.project=${stackName}`);
  }
  return parts.join(' && ');
}

export function buildPruneCommandPreview(opts: PruneOptionsState, stackNames?: string[]): string {
  if (stackNames && stackNames.length > 0) {
    return stackNames
      .map((name) => buildSingleStackPruneCommand(opts, name))
      .filter(Boolean)
      .join('\n');
  }
  const parts: string[] = [];
  if (opts.containers) parts.push('docker container prune -f');
  if (opts.images) {
    parts.push(opts.all_unused_images ? 'docker image prune -a -f' : 'docker image prune -f');
  }
  if (opts.volumes) parts.push('docker volume prune -a -f');
  if (opts.networks) parts.push('docker network prune -f');
  return parts.join(' && ');
}

interface DockerPruneModalProps {
  options: PruneOptionsState;
  stackNames?: string[];
  onChange: (next: PruneOptionsState) => void;
  onConfirm: () => void;
  onClose: () => void;
}

export default function DockerPruneModal({
  options,
  stackNames,
  onChange,
  onConfirm,
  onClose,
}: DockerPruneModalProps) {
  const { t } = useI18n();
  const hasStacks = Boolean(stackNames && stackNames.length > 0);
  const isSingleStack = Boolean(stackNames && stackNames.length === 1);
  const isMultiStack = Boolean(stackNames && stackNames.length > 1);
  const preview = buildPruneCommandPreview(options, stackNames);
  const canRun = Boolean(preview);

  const modalTitle = isSingleStack
    ? t('stacks.pruneModal.singleTitle', { name: stackNames![0] })
    : isMultiStack
      ? t('stacks.pruneModal.multiTitle', { count: stackNames!.length })
      : t('containers.pruneModal.title');

  const modalDesc = isSingleStack
    ? t('stacks.pruneModal.singleDesc', { name: stackNames![0] })
    : isMultiStack
      ? t('stacks.pruneModal.multiDesc', { count: stackNames!.length })
      : t('containers.pruneModal.desc');

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Trash2 className="h-4 w-4 text-amber-400" />
            <h3 className="text-sm font-semibold text-white">{modalTitle}</h3>
          </div>
          <button
            type="button"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5 text-xs">
          <p className="text-slate-300">{modalDesc}</p>

          {isMultiStack && (
            <div className="flex flex-wrap gap-1.5">
              {stackNames!.map((name) => (
                <span
                  key={name}
                  className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-300"
                >
                  {name}
                </span>
              ))}
            </div>
          )}

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 hover:border-slate-700">
            <input
              type="checkbox"
              checked={options.containers}
              onChange={(e) => onChange({ ...options, containers: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
            />
            <div>
              <div className="font-medium text-white">{t('containers.pruneModal.containers')}</div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                {t('containers.pruneModal.containersDesc')}
              </div>
            </div>
          </label>

          <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                checked={options.images}
                onChange={(e) => onChange({ ...options, images: e.target.checked })}
                className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
              />
              <div>
                <div className="font-medium text-white">{t('containers.pruneModal.images')}</div>
                <div className="mt-0.5 text-[11px] text-slate-400">
                  {t('containers.pruneModal.imagesDesc')}
                </div>
              </div>
            </label>
            {options.images && (
              <label className="ml-6 flex cursor-pointer items-start gap-2.5 rounded-md border border-slate-800/80 bg-slate-900/70 p-2.5">
                <input
                  type="checkbox"
                  checked={options.all_unused_images}
                  onChange={(e) => onChange({ ...options, all_unused_images: e.target.checked })}
                  className="mt-0.5 h-3.5 w-3.5 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
                />
                <div>
                  <div className="text-[11px] font-medium text-slate-200">
                    {t('containers.pruneModal.allUnusedImages')}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    {t('containers.pruneModal.allUnusedImagesDesc')}
                  </div>
                </div>
              </label>
            )}
          </div>

          <label
            className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 ${
              options.volumes
                ? 'border-rose-500/50 bg-rose-500/10'
                : 'border-slate-800 bg-slate-950/60 hover:border-rose-500/30'
            }`}
          >
            <input
              type="checkbox"
              checked={options.volumes}
              onChange={(e) => onChange({ ...options, volumes: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-rose-500 focus:ring-rose-500"
            />
            <div>
              <div className="inline-flex items-center gap-1.5 font-medium text-rose-300">
                <AlertTriangle className="h-3.5 w-3.5" />
                {t('containers.pruneModal.volumes')}
              </div>
              <div className="mt-0.5 text-[11px] text-rose-200/80">
                {t('containers.pruneModal.volumesDesc')}
              </div>
            </div>
          </label>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3 hover:border-slate-700">
            <input
              type="checkbox"
              checked={options.networks}
              onChange={(e) => onChange({ ...options, networks: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
            />
            <div>
              <div className="font-medium text-white">{t('containers.pruneModal.networks')}</div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                {t('containers.pruneModal.networksDesc')}
              </div>
            </div>
          </label>

          {canRun ? (
            <div className="space-y-1">
              <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                {t('containers.pruneModal.commandPreview')}
              </div>
              <pre
                className={`overflow-x-auto rounded-lg border border-slate-800 bg-black px-3 py-2 font-mono text-[11px] text-amber-300 ${
                  hasStacks ? 'whitespace-pre-wrap break-all' : ''
                }`}
              >
                $ {preview}
              </pre>
            </div>
          ) : (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-[11px] text-rose-300">
              {t('containers.pruneModal.selectOneHint')}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
          <button
            type="button"
            title={t('containers.pruneModal.tooltip.cancel')}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={!canRun}
            title={t('containers.pruneModal.tooltip.confirm')}
            onClick={onConfirm}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-50 ${
              options.volumes ? 'bg-rose-600 hover:bg-rose-500' : 'bg-amber-600 hover:bg-amber-500'
            }`}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('containers.pruneModal.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
