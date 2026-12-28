import { clampColumnSize } from '@adecore/ui';
import { useUi } from '@/state/ui';
import { MIN_CANVAS_WIDTH, useWindowWidth } from '@/surface/useWindowWidth';

/* How wide the list is when it is open, until a person drags it. The inner column keeps its width while the
   wrapper animates to zero, so nothing reflows on the way out. */
export const SIDEBAR_WIDTH_PX = 248;

function maxWidth(windowWidth: number): number {
    return Math.max(200, Math.min(480, windowWidth - MIN_CANVAS_WIDTH));
}

const MIN_WIDTH_PX = 200;

/* A panel in the sidebar brings a minimum of its own, which holds on screen only. */
export function sidebarBounds(minWidth = MIN_WIDTH_PX): { min: number; max(): number } {
    return { min: Math.max(MIN_WIDTH_PX, minWidth), max: () => maxWidth(window.innerWidth) };
}

/* The width the list stands at, clamped, since the window may be narrower than when it was dragged. */
export function useSidebarWidth(minWidth?: number): number {
    const windowWidth = useWindowWidth();
    const stored = useUi((state) => state.sidebarWidth) ?? SIDEBAR_WIDTH_PX;

    return clampColumnSize({ min: sidebarBounds(minWidth).min, max: () => maxWidth(windowWidth) }, stored);
}
