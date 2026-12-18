import type { ReactNode } from 'react';

export function SiteBanner({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <div id={id} role="status" className="border-b border-peach/15 bg-peach-soft text-peach">
      <div className="container py-2 text-balance text-center text-[13px]">{children}</div>
    </div>
  );
}
