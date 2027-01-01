import React from 'react';

export default function StickyPageHeader({
  children,
  className = 'space-y-4',
  withDivider = false,
  disabled = false,
}: {
  children: React.ReactNode;
  className?: string;
  withDivider?: boolean;
  disabled?: boolean;
}) {
  if (disabled) {
    return <div className={className}>{children}</div>;
  }

  return (
    <div
      className={`md:sticky md:top-0 md:z-20 md:-mx-6 md:bg-slate-950/95 md:px-6 md:pt-5 md:backdrop-blur-md ${
        withDivider ? 'md:border-b md:border-slate-800/80 md:pb-3' : 'md:pb-0.5'
      } ${className}`}
    >
      {children}
    </div>
  );
}
