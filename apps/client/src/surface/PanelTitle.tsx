import type { ReactNode } from 'react';

/* The name in the header of a panel or of the sidebar. */
export function PanelTitle({ children }: { children: ReactNode }) {
    return <span className="panel-title shrink-0 text-xs font-medium text-text">{children}</span>;
}
