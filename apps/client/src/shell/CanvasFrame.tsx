import { ContextMenu } from '@adecore/ui';
import { canvasFrame } from '@ruimte/contracts';
import clsx from 'clsx';
import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { StoreApi } from 'zustand';
import { snapToGrid, type Point } from '@/canvas-model/math';
import { useZoomVariable } from '@/canvas/on-screen';
import { placeCanvas } from '@/main-canvas/actions';
import type { PlaneState } from '@/main-canvas/camera';
import { contentOfEditor } from '@/main-canvas/members';
import type { CanvasRef } from '@/main-canvas/rules';
import { useCanvas, useCanvasStore } from '@/state/canvas';
import { ViewMenuItems } from '@/view-menu/ViewMenuItems';

/* A drag of the frame by its title: where the canvas stood and where the pointer went down. */
interface FrameDrag {
    pointerId: number;
    from: Point;
    at: Point;
    /* Where the frame was dragged to last, or null while it did not move. */
    to: Point | null;
}

/*
 * The frame a canvas has on a main canvas, drawn in the canvas's own world under everything on it. It goes around what the
 * canvas holds, so it grows with it. Its title names the canvas, moves it and has its menu.
 */
export function CanvasFrame({
    canvas,
    name,
    at,
    focused,
    plane
}: {
    canvas: CanvasRef;
    name: string;
    at: Point;
    focused: boolean;
    plane: StoreApi<PlaneState>;
}) {
    const { projectId, viewId } = canvas;
    const { t } = useTranslation('canvas');
    const canvasStore = useCanvasStore();
    const nodes = useCanvas((state) => state.nodes);
    const texts = useCanvas((state) => state.texts);
    const lines = useCanvas((state) => state.lines);
    const frame = canvasFrame(contentOfEditor({ nodes, texts, lines }));
    const frameRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<FrameDrag | null>(null);
    useZoomVariable(frameRef, canvasStore);

    // A canvas that leaves in the middle of a drag must not stand at that place when it comes back.
    useEffect(
        () => () => {
            const to = dragRef.current?.to ?? null;

            if (to !== null) {
                plane.getState().release({ projectId, viewId }, to);
            }
        },
        [plane, projectId, viewId]
    );

    const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
        // The canvas around it reads a press as one on its empty ground.
        event.stopPropagation();

        if (event.button !== 0) {
            return;
        }

        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = { pointerId: event.pointerId, from: { x: event.clientX, y: event.clientY }, at, to: null };
    };

    const onPointerMove = (event: ReactPointerEvent<HTMLElement>): void => {
        const drag = dragRef.current;

        if (drag === null || drag.pointerId !== event.pointerId) {
            return;
        }

        const { zoom } = plane.getState().camera;
        const next = { x: snapToGrid(drag.at.x + (event.clientX - drag.from.x) / zoom), y: snapToGrid(drag.at.y + (event.clientY - drag.from.y) / zoom) };

        if (drag.to !== null || next.x !== drag.at.x || next.y !== drag.at.y) {
            drag.to = next;
            plane.getState().hold(canvas, next);
        }
    };

    const end = (save: boolean): void => {
        const to = dragRef.current?.to ?? null;
        dragRef.current = null;

        if (to === null) {
            return;
        }

        if (!save) {
            plane.getState().release(canvas, to);

            return;
        }

        // Held until the machine answered, or the frame would jump back for that moment. A refusal puts it back.
        void placeCanvas(canvas, to).finally(() => plane.getState().release(canvas, to));
    };

    return (
        <div
            ref={frameRef}
            data-canvas-frame=""
            className={clsx('absolute rounded-xl border bg-canvas-bg', focused ? 'border-accent' : 'border-border-strong')}
            style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h }}
        >
            <ContextMenu.Root>
                <ContextMenu.Trigger
                    render={<div />}
                    aria-label={t('mainCanvas.moveCanvas', { name })}
                    className={clsx(
                        'absolute bottom-full left-0 max-w-80 origin-bottom-left cursor-grab touch-none truncate px-1 pb-1 text-sm select-none active:cursor-grabbing',
                        focused ? 'font-medium text-text' : 'text-text-muted'
                    )}
                    // At the same size on screen at every zoom, since it is what a person finds and grabs the canvas by.
                    style={{ transform: 'scale(calc(1 / var(--canvas-zoom, 1)))' }}
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={() => end(true)}
                    onPointerCancel={() => end(false)}
                    onDoubleClick={(event) => event.stopPropagation()}
                    // The canvas must not open its own menu as well.
                    onContextMenu={(event) => event.stopPropagation()}
                >
                    {name}
                </ContextMenu.Trigger>
                <ContextMenu.Popup>
                    <ViewMenuItems viewId={viewId} kind="canvas" />
                </ContextMenu.Popup>
            </ContextMenu.Root>
        </div>
    );
}
