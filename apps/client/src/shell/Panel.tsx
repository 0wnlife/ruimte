import { clampColumnSize, CloseButton, Separator, SlidingColumn } from '@adecore/ui';
import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import { PanelFrame } from '@/shell/PanelFrame';
import { closesFromRail, panelLabel, usePanelEntry } from '@/shell/panels';
import { useShownPanel, useUi } from '@/state/ui';
import { usePanelGap } from '@/surface/panel-layout';
import { useKeyOf } from '@/surface/shortcut-overrides';
import { useInstantWidth } from '@/surface/useInstantWidth';
import { MIN_CANVAS_WIDTH, useWindowWidth } from '@/surface/useWindowWidth';

const DEFAULT_WIDTH = 540;

/* Keep the inner column at its stored width while the outer split animates, avoiding content reflow. */
export function Panel() {
    const gap = usePanelGap();
    const { t } = useTranslation('shell');
    const panel = useShownPanel();
    const togglePanelKey = useKeyOf('panel-toggle');
    const stored = useUi((s) => s.panelWidth);
    const planOpen = useUi((s) => s.planOpen);
    const entry = usePanelEntry(panel.kind);
    const windowWidth = useWindowWidth();
    const bounds = { min: entry?.minWidth ?? 240, max: () => windowWidth - MIN_CANVAS_WIDTH };
    // The project may have been on a wider window than this one, so its width is clamped on the way in.
    const width = clampColumnSize(bounds, stored ?? DEFAULT_WIDTH);

    const instant = useInstantWidth();

    return (
        <SlidingColumn
            // SlidingColumn draws the element, so a theme's hook is set on it from here.
            ref={(element) => element?.setAttribute('data-surface', 'panel')}
            open={panel.open}
            gap={gap}
            // Beside the sheet its edge is the sheet's; beside an open plan it draws its own line.
            edge={planOpen}
            width={width}
            bounds={bounds}
            instant={instant}
            onWidthChange={(next) => useUi.getState().setPanelWidth(next)}
        >
            <PanelFrame
                kind={panel.kind}
                variant="title-bar"
                // The column's own line stands there already beside an open plan.
                headerClassName={clsx('app-drag', planOpen && gap === 0 && 'after:hidden')}
                // A panel with a toggle in the rail closes there; one without keeps a close button of its own.
                close={
                    entry !== undefined &&
                    !closesFromRail(entry.kind) && (
                        <>
                            <Separator className="peer-empty:hidden" />
                            <CloseButton
                                label={t('panel.close', { name: panelLabel(entry) })}
                                kbd={togglePanelKey}
                                onClick={() => useUi.getState().setPanel({ open: false })}
                            />
                        </>
                    )
                }
            />
        </SlidingColumn>
    );
}
