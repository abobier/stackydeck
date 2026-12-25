import React from 'react';
import { Loader2 } from 'lucide-react';
import { useI18n } from '../i18n';

export default function LoadingSpinner({
  label,
  compact = false,
  className = '',
}: {
  label?: string;
  compact?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex items-center justify-center gap-2 text-slate-400 ${
        compact ? 'px-3 py-5 text-xs' : 'px-4 py-10 text-sm'
      } ${className}`}
    >
      <Loader2 className={`shrink-0 animate-spin text-sky-400 ${compact ? 'h-4 w-4' : 'h-5 w-5'}`} />
      <span>{label ?? t('common.loading')}</span>
    </div>
  );
}
