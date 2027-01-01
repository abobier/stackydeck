import React, { useEffect, useRef, useState } from 'react';
import { Check, CheckCircle2, Copy, ExternalLink, Loader2, X, XCircle } from 'lucide-react';
import { useI18n } from '../i18n';

export interface ExecutionOutputState {
  title: string;
  command: string;
  status: 'running' | 'ok' | 'err';
  output: string;
  runningHint?: string;
  actionLink?: {
    label: string;
    href: string;
    title: string;
  };
}

export default function ExecutionOutputModal({
  state,
  onClose,
}: {
  state: ExecutionOutputState;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const outputRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    if (stickToBottomRef.current && outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [state.output, state.status]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && state.status !== 'running') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, state.status]);

  const statusLabel =
    state.status === 'running'
      ? t('stacks.execModal.running')
      : state.status === 'ok'
        ? t('stacks.execModal.success')
        : t('stacks.execModal.error');

  const statusStyle =
    state.status === 'running'
      ? 'bg-sky-500/15 text-sky-400'
      : state.status === 'ok'
        ? 'bg-emerald-500/15 text-emerald-400'
        : 'bg-rose-500/15 text-rose-400';

  const handleCopy = async () => {
    try {
      const content = state.output || t('stacks.execModal.noOutput');
      await navigator.clipboard.writeText(`$ ${state.command}\n\n${content}`);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && state.status !== 'running') {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[85dvh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {state.status === 'running' ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sky-400" />
            ) : state.status === 'ok' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            ) : (
              <XCircle className="h-4 w-4 shrink-0 text-rose-400" />
            )}
            <h3 className="truncate text-sm font-semibold text-white">{state.title}</h3>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusStyle}`}>
              {statusLabel}
            </span>
          </div>
          <button
            type="button"
            disabled={state.status === 'running'}
            title={t('stacks.execModal.tooltip.close')}
            aria-label={t('stacks.execModal.tooltip.close')}
            onClick={onClose}
            className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
          <div className="overflow-x-auto rounded-lg border border-slate-800 bg-black px-3 py-2 font-mono text-xs text-sky-300">
            $ {state.command}
          </div>

          <div
            ref={outputRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
            }}
            className="max-h-[50dvh] min-h-[140px] overflow-auto rounded-lg border border-slate-800 bg-black p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-slate-200"
          >
            {state.status === 'running' ? (
              state.output ? (
                <>
                  {state.output}
                  <div className="mt-2 animate-pulse text-sky-400">
                    {state.runningHint || t('stacks.execModal.runningHint')}
                  </div>
                </>
              ) : (
                <span className="animate-pulse text-sky-400">
                  {state.runningHint || t('stacks.execModal.runningHint')}
                </span>
              )
            ) : (
              state.output || t('stacks.execModal.noOutput')
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
          {state.status !== 'running' && state.actionLink && (
            <a
              href={state.actionLink.href}
              title={state.actionLink.title}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {state.actionLink.label}
            </a>
          )}
          {(state.status !== 'running' || state.output.length > 0) && (
            <button
              type="button"
              title={t('stacks.execModal.tooltip.copy')}
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copied ? t('stacks.execModal.copied') : t('stacks.execModal.copy')}
            </button>
          )}
          <button
            type="button"
            disabled={state.status === 'running'}
            title={t('stacks.execModal.tooltip.close')}
            onClick={onClose}
            className="rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {t('common.close')}
          </button>
        </div>
      </div>
    </div>
  );
}
