import React, { useEffect, useRef } from 'react';
import { AlertTriangle, CheckSquare, Loader2, X } from 'lucide-react';
import { useI18n } from '../i18n';

export function SelectAllCheckbox({
  checked,
  indeterminate,
  disabled = false,
  title,
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled?: boolean;
  title: string;
  ariaLabel: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      onChange={onChange}
      className="h-4 w-4 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
    />
  );
}

export function BulkActionBar({
  count,
  onClear,
  busy = false,
  children,
}: {
  count: number;
  onClear: () => void;
  busy?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  if (count <= 0) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-500/35 bg-sky-500/10 px-3.5 py-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/20 px-2.5 py-1 font-semibold text-sky-200 ring-1 ring-sky-500/35">
          <CheckSquare className="h-3.5 w-3.5" />
          {t('bulk.selectedCount', { count })}
        </span>
        <button
          type="button"
          disabled={busy}
          title={t('bulk.tooltip.clear')}
          onClick={onClear}
          className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-900/70 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-50"
        >
          <X className="h-3 w-3" />
          {t('bulk.clearSelection')}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">{children}</div>
    </div>
  );
}

export function BulkConfirmModal({
  title,
  description,
  items,
  warning,
  confirmLabel,
  confirmVariant = 'primary',
  busy = false,
  onConfirm,
  onClose,
}: {
  title: string;
  description: string;
  items: string[];
  warning?: string;
  confirmLabel: string;
  confirmVariant?: 'danger' | 'primary' | 'amber';
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const maxPreview = 20;
  const visibleItems = items.slice(0, maxPreview);
  const remaining = items.length - visibleItems.length;

  const btnClass =
    confirmVariant === 'danger'
      ? 'bg-rose-600 hover:bg-rose-500'
      : confirmVariant === 'amber'
        ? 'bg-amber-600 hover:bg-amber-500'
        : 'bg-sky-600 hover:bg-sky-500';

  const iconColor =
    confirmVariant === 'danger'
      ? 'text-rose-400'
      : confirmVariant === 'amber'
        ? 'text-amber-400'
        : 'text-sky-400';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4"
      onClick={(ev) => {
        if (!busy && ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className={`h-4 w-4 shrink-0 ${iconColor}`} />
            <h3 className="truncate text-sm font-semibold text-white">{title}</h3>
          </div>
          <button
            type="button"
            disabled={busy}
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
            className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5 text-xs">
          <p className="text-slate-300">{description}</p>

          {warning && (
            <div
              className={`flex items-start gap-2 rounded-lg border p-3 ${
                confirmVariant === 'danger'
                  ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                  : 'border-amber-500/40 bg-amber-500/10 text-amber-200'
              }`}
            >
              <AlertTriangle
                className={`mt-0.5 h-4 w-4 shrink-0 ${
                  confirmVariant === 'danger' ? 'text-rose-400' : 'text-amber-400'
                }`}
              />
              <span>{warning}</span>
            </div>
          )}

          {visibleItems.length > 0 && (
            <div className="max-h-52 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/70 p-3 font-mono text-[11px] text-slate-200">
              <ul className="space-y-1">
                {visibleItems.map((item, idx) => (
                  <li key={`${item}-${idx}`} className="truncate">
                    • {item}
                  </li>
                ))}
              </ul>
              {remaining > 0 && (
                <div className="mt-2 border-t border-slate-800 pt-1.5 text-slate-400">
                  {t('bulk.moreItems', { count: remaining })}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
          <button
            type="button"
            disabled={busy}
            title={t('common.cancel')}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={busy}
            title={confirmLabel}
            onClick={onConfirm}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-50 ${btnClass}`}
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
