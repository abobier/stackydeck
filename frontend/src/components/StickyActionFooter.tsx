import React from 'react';

export default function StickyActionFooter({
  left,
  children,
  className,
}: {
  left?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`sticky bottom-16 z-20 rounded-xl border border-slate-700/80 bg-slate-900/95 px-4 py-3 shadow-lg shadow-black/30 backdrop-blur-md md:bottom-0 ${
        className ?? ''
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        {left ? <div className="min-w-0 flex-1 text-xs">{left}</div> : <div />}
        <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
          {children}
        </div>
      </div>
    </div>
  );
}
