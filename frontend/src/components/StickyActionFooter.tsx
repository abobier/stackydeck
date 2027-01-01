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
    <>
      <div className="h-20 md:h-16" aria-hidden="true" />
      <div
        className={`!mt-0 fixed right-0 left-0 bottom-[calc(57px+env(safe-area-inset-bottom,0px))] z-20 border-t border-slate-800 bg-slate-900/95 shadow-[0_-6px_20px_rgba(0,0,0,0.28)] backdrop-blur-md md:bottom-0 md:left-56 lg:left-60 ${
          className ?? ''
        }`}
      >
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 sm:px-4 md:px-6 md:py-3">
          {left ? <div className="min-w-0 flex-1 text-xs">{left}</div> : <div />}
          <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
            {children}
          </div>
        </div>
      </div>
    </>
  );
}
