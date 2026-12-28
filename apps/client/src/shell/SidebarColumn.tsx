import { SlidingColumn } from '@adecore/ui';
import { PanelFrame } from '@/shell/PanelFrame';
import { usePanelEntry } from '@/shell/panels';
import { Sidebar } from '@/sidebar/Sidebar';
import { sidebarBounds, useSidebarWidth } from '@/sidebar/sidebar-width';
import { useShownSidebarPane, useUi } from '@/state/ui';
import { usePanelGap } from '@/surface/panel-layout';
import { useInstantWidth } from '@/surface/useInstantWidth';

/* The column at the left of the work: the list of views, or a panel in its place. */
export function SidebarColumn() {
    const gap = usePanelGap();
    const open = useUi((s) => s.sidebarOpen);
    const pane = useShownSidebarPane();
    const minWidth = usePanelEntry(pane)?.minWidth;
    const width = useSidebarWidth(minWidth);
    const instant = useInstantWidth();

    return (
        <Sidebar
            column={(views) => (
                <SlidingColumn
                    // SlidingColumn draws the element, so its id and a theme's hook are set on it from here.
                    ref={(element) => {
                        element?.setAttribute('id', 'app-sidebar');
                        element?.setAttribute('data-surface', 'sidebar');
                    }}
                    side="left"
                    open={open}
                    gap={gap}
                    width={width}
                    bounds={sidebarBounds(minWidth)}
                    instant={instant}
                    onWidthChange={(next) => useUi.getState().setSidebarWidth(next)}
                >
                    {pane === 'views' ? views : <PanelFrame kind={pane} variant="pane" />}
                </SlidingColumn>
            )}
        />
    );
}
