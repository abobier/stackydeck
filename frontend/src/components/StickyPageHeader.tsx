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
      className={`md:sticky md:-top-3 md:z-20 md:-mx-3 md:-mt-6 md:bg-slate-950/95 md:px-3 md:pt-6 md:backdrop-blur-md ${
        withDivider ? 'md:border-b md:border-slate-800/80 md:pb-3' : 'md:pb-0.5'
      } ${className}`}
    >
      {children}
    </div>
  );
}
