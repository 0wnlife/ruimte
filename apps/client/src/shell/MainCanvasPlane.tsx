import { Button, ContextMenu, DockShell, ErrorBoundary, Icon, PaneBar, useTopRowSlot, ZoomControls } from '@adecore/ui';
import type { MainCanvas, MainCanvasMember } from '@ruimte/contracts';
import clsx from 'clsx';
import { Layers } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore, type StoreApi } from 'zustand';
import { groundPlacement, toWorld, type Point } from '@/canvas-model/math';
import { Canvas } from '@/canvas/Canvas';
import { PromptStack } from '@/canvas/PromptStack';
import { nodeTakesWheel } from '@/canvas/wheel-owner';
import { cellsMoved, registerCell } from '@/layout/cell-rects';
import { pinScroll } from '@/layout/pin-scroll';
import { joinMainCanvas, leaveMainCanvas } from '@/main-canvas/actions';
import { linkCamera, planeOf, type PlaneState } from '@/main-canvas/camera';
import { canvasJoining } from '@/main-canvas/drop';
import { MainCanvasItems } from '@/main-canvas/MainCanvasItems';
import { frameOfMember, standOf, type MemberStand } from '@/main-canvas/members';
import { useNameOfCanvas } from '@/main-canvas/names';
import { nameOfMainCanvas } from '@/main-canvas/rules';
import { useMainCanvas, useProjectId } from '@/main-canvas/use-main-canvases';
import { CanvasFrame } from '@/shell/CanvasFrame';
import { Dock } from '@/shell/Dock';
import { cameraLocksOf, defaultCanvases, liveCanvas } from '@/state/canvas';
import { useEndpointId } from '@/state/current-endpoint';
import { useDocument } from '@/state/document';
import { useSettings } from '@/state/settings';
import { reachElsewhere } from '@/state/view-homes';
import { CellViewContext } from '@/state/workspace-stores';
import { useWheelCamera } from '@/surface/canvas/use-wheel-camera';
import { CellOverlay } from '@/surface/CellOverlay';
import { useKeyOf } from '@/surface/shortcut-overrides';
import { carriesView, draggedViewId, dragging, setDragging } from '@/surface/view-drag';

/* The canvas on the main canvas an element belongs to. */
function memberUnder(target: EventTarget | null): string | null {
    return (target instanceof Element ? target.closest<HTMLElement>('[data-split-cell]')?.dataset.viewId : undefined) ?? null;
}

/*
 * A main canvas over the whole grid: each canvas on it in a frame, all of them seen through one camera. The canvas a person
 * works in has the focus as a cell of the grid has it, and a press between the frames gives it to the main canvas itself.
 */
export function MainCanvasPlane({ id }: { id: string }) {
    const mainCanvas = useMainCanvas(id);

    // The list answers a moment after the main canvas ended, and the grid takes its place then.
    return mainCanvas === null ? null : <Plane mainCanvas={mainCanvas} />;
}

function Plane({ mainCanvas }: { mainCanvas: MainCanvas }) {
    const { t } = useTranslation('canvas');
    const plane = planeOf(mainCanvas.id);
    const areaRef = useRef<HTMLDivElement>(null);
    const groundRef = useRef<HTMLDivElement>(null);
    const slot = useTopRowSlot();
    const projectId = useProjectId();
    const views = useDocument((state) => state.views);
    const focused = useDocument((state) => state.plane?.focused ?? null);
    const drawn = useDocument((state) => state.plane?.members);
    const nameOfCanvas = useNameOfCanvas(useEndpointId());
    const held = useStore(plane, (state) => state.held);
    const [dockHidden, setDockHidden] = useState(false);

    /* The box over the whole main canvas, for what belongs to no one canvas on it. */
    useLayoutEffect(() => {
        registerCell(mainCanvas.id, areaRef.current);

        return () => registerCell(mainCanvas.id, null);
    }, [mainCanvas.id]);

    useLayoutEffect(() => {
        const area = areaRef.current;

        if (area === null) {
            return;
        }

        const observer = new ResizeObserver(([entry]) => {
            plane.getState().setViewport({ w: entry!.contentRect.width, h: entry!.contentRect.height });
            cellsMoved();
        });
        observer.observe(area);
        const unpin = pinScroll(area);

        return () => {
            observer.disconnect();
            unpin();
        };
    }, [plane]);

    /* By hand, as the canvas moves its own ground, so a pan renders nothing. */
    useLayoutEffect(() => {
        const follow = (): void => {
            if (groundRef.current !== null) {
                Object.assign(groundRef.current.style, groundPlacement(plane.getState().camera));
            }
        };

        follow();

        return plane.subscribe((state, before) => {
            if (state.camera !== before.camera) {
                follow();
            }
        });
    }, [plane]);

    const setPanning = (panning: boolean): void => {
        for (const viewId of useDocument.getState().plane?.members ?? []) {
            liveCanvas(viewId)?.setPanning(panning);
        }
    };

    useWheelCamera(areaRef, plane, {
        // The canvas a person works in has its locks in its dock, and they hold for the one camera there is.
        locks: () => {
            const viewId = useDocument.getState().plane?.focused ?? null;
            const canvas = viewId === null ? null : liveCanvas(viewId);

            return canvas === null ? { pan: false, zoom: false } : cameraLocksOf(canvas);
        },
        onPan: setPanning,
        defer: (event, zooming) => {
            const viewId = zooming ? null : memberUnder(event.target);
            const canvas = viewId === null ? null : liveCanvas(viewId);

            return canvas !== null && nodeTakesWheel(canvas, event.target);
        }
    });

    const onDragOver = (event: ReactDragEvent<HTMLElement>): void => {
        // The payload is kept from the page during a drag, so what is dragged is asked of the window it began in.
        if (carriesView(event.dataTransfer) && canvasJoining(mainCanvas, dragging()) !== null) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
        }
    };

    const onDrop = (event: ReactDragEvent<HTMLElement>): void => {
        const viewId = canvasJoining(mainCanvas, draggedViewId(event.dataTransfer));
        const area = event.currentTarget.getBoundingClientRect();

        if (viewId !== null) {
            event.preventDefault();
            const pointer = { x: event.clientX - area.left, y: event.clientY - area.top };
            void joinMainCanvas(mainCanvas.id, viewId, toWorld(plane.getState().camera, pointer));
        }

        setDragging(null);
    };

    return (
        <div className="absolute inset-0 flex flex-col">
            <PaneBar
                data-cell-bar=""
                title={
                    <>
                        <Icon icon={Layers} size={14} className="shrink-0 text-text-muted" />
                        <span className="min-w-0 truncate text-sm font-medium">{nameOfMainCanvas(mainCanvas, nameOfCanvas)}</span>
                    </>
                }
                focused={focused === null}
                onClose={() => useDocument.getState().leavePlane()}
                closeLabel={t('mainCanvas.close')}
                moreActionsLabel={t('mainCanvas.moreActions')}
                container={slot}
                menu={<MainCanvasItems mainCanvas={mainCanvas} />}
            />
            <div ref={areaRef} data-split-grid="" className="relative min-h-0 grow overflow-hidden" onDragOver={onDragOver} onDrop={onDrop}>
                <Ground groundRef={groundRef} plane={plane} mainCanvas={mainCanvas} onPan={setPanning} />
                {mainCanvas.members.map((member) => {
                    const stand = standOf(member, projectId, views);
                    const name = nameOfCanvas(member)?.canvas ?? t('mainCanvas.unknown');
                    const key = `${member.projectId}\n${member.viewId}`;
                    const at = held[member.viewId] ?? member;

                    // Drawn once the document gave it an editor, a moment after it joined.
                    return stand === 'here' && drawn?.includes(member.viewId) === true ? (
                        <Member
                            key={key}
                            viewId={member.viewId}
                            name={name}
                            x={at.x}
                            y={at.y}
                            focused={focused === member.viewId}
                            plane={plane}
                            areaRef={areaRef}
                            onDockHiddenChange={setDockHidden}
                        />
                    ) : stand === 'here' ? null : (
                        <AbsentCanvas key={key} member={member} name={name} stand={stand} plane={plane} />
                    );
                })}
                <CellViewContext.Provider value={mainCanvas.id}>
                    <CellOverlay slot="cell">
                        {focused === null && <PlaneDock plane={plane} onHiddenChange={setDockHidden} />}
                        <PromptStack stackId={mainCanvas.id} viewIds={drawn ?? []} dockShown={!dockHidden} />
                    </CellOverlay>
                </CellViewContext.Provider>
            </div>
        </div>
    );
}

/* What is between the frames: a press there takes the focus off every canvas and a drag moves the main canvas. */
function Ground({
    groundRef,
    plane,
    mainCanvas,
    onPan
}: {
    groundRef: RefObject<HTMLDivElement | null>;
    plane: StoreApi<PlaneState>;
    mainCanvas: MainCanvas;
    onPan: (panning: boolean) => void;
}) {
    const last = useRef<Point | null>(null);
    const [panning, setPanning] = useState(false);

    const pan = (active: boolean): void => {
        setPanning(active);
        onPan(active);
    };

    const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
        useDocument.getState().focusMember(null);

        if (event.button > 1) {
            return;
        }

        (document.activeElement as HTMLElement | null)?.blur();
        event.currentTarget.setPointerCapture(event.pointerId);
        last.current = { x: event.clientX, y: event.clientY };
        pan(true);
    };

    const onPointerMove = (event: ReactPointerEvent<HTMLElement>): void => {
        if (last.current !== null) {
            plane.getState().panBy(event.clientX - last.current.x, event.clientY - last.current.y);
            last.current = { x: event.clientX, y: event.clientY };
        }
    };

    const stop = (): void => {
        if (last.current !== null) {
            last.current = null;
            pan(false);
        }
    };

    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<div />}
                ref={groundRef}
                data-main-canvas-ground=""
                className={clsx('canvas-ground absolute inset-0 touch-none', panning ? 'cursor-grabbing' : 'cursor-grab')}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={stop}
                onPointerCancel={stop}
                onLostPointerCapture={stop}
            />
            <ContextMenu.Popup>
                <MainCanvasItems mainCanvas={mainCanvas} />
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}

function Member({
    viewId,
    name,
    x,
    y,
    focused,
    plane,
    areaRef,
    onDockHiddenChange
}: {
    viewId: string;
    name: string;
    x: number;
    y: number;
    focused: boolean;
    plane: StoreApi<PlaneState>;
    areaRef: RefObject<HTMLDivElement | null>;
    onDockHiddenChange: (hidden: boolean) => void;
}) {
    const { t } = useTranslation('shell');

    /* The whole main canvas is the box the canvas is measured against and its pages are clipped to. */
    useLayoutEffect(() => {
        registerCell(viewId, areaRef.current);

        return () => registerCell(viewId, null);
    }, [viewId, areaRef]);

    useLayoutEffect(() => {
        const canvas = defaultCanvases.peek(viewId);

        return canvas === null ? undefined : linkCamera(plane, canvas, { x, y });
    }, [viewId, plane, x, y]);

    const focus = (): void => {
        useDocument.getState().focusMember(viewId);
    };

    return (
        <CellViewContext.Provider value={viewId}>
            <div
                data-split-cell=""
                data-view-id={viewId}
                className={clsx('pointer-events-none absolute inset-0', focused && 'z-10')}
                onPointerDownCapture={focus}
                onFocusCapture={focus}
            >
                <ErrorBoundary label={t('viewHost.failed')} resetKeys={[viewId]}>
                    <Canvas frame={<CanvasFrame viewId={viewId} name={name} at={{ x, y }} focused={focused} plane={plane} />} />
                </ErrorBoundary>
                <CellOverlay slot="cell">{focused && <Dock onHiddenChange={onDockHiddenChange} />}</CellOverlay>
            </div>
        </CellViewContext.Provider>
    );
}

/* A canvas this window cannot draw keeps its place, with the reason and the way on. */
function AbsentCanvas({
    member,
    name,
    stand,
    plane
}: {
    member: MainCanvasMember;
    name: string;
    stand: Exclude<MemberStand, 'here'>;
    plane: StoreApi<PlaneState>;
}) {
    const { t } = useTranslation('canvas');
    const camera = useStore(plane, (state) => state.camera);
    const frame = frameOfMember(member);
    const words = { elsewhere: t('mainCanvas.elsewhere'), gone: t('mainCanvas.gone'), 'other-project': t('mainCanvas.otherProject') };

    return (
        <div
            className="absolute top-0 left-0 flex origin-top-left flex-col items-center justify-center gap-3 rounded-xl border border-border-strong bg-canvas-bg p-6 text-center"
            style={{
                width: frame.w,
                height: frame.h,
                transform: `translate(${camera.x + frame.x * camera.zoom}px, ${camera.y + frame.y * camera.zoom}px) scale(${camera.zoom})`
            }}
        >
            <p className="text-sm font-medium text-text">{name}</p>
            <p className="text-sm text-text-muted">{words[stand]}</p>
            {stand === 'elsewhere' && <Button onClick={() => reachElsewhere(member.viewId)}>{t('mainCanvas.show')}</Button>}
            {stand === 'gone' && <Button onClick={() => void leaveMainCanvas(member)}>{t('mainCanvas.remove')}</Button>}
        </div>
    );
}

/* The zoom of the main canvas itself, where a canvas with the focus has its own dock. */
function PlaneDock({ plane, onHiddenChange }: { plane: StoreApi<PlaneState>; onHiddenChange: (hidden: boolean) => void }) {
    const zoom = useStore(plane, (state) => state.camera.zoom);
    const autoHide = useSettings((state) => state.dockAutoHide);
    const shortcuts = { zoomReset: useKeyOf('zoom-reset'), fitAll: useKeyOf('fit') };

    return (
        <DockShell className="px-4" autoHide={autoHide} onHiddenChange={onHiddenChange}>
            <ZoomControls zoom={zoom} shortcuts={shortcuts} onZoomChange={(next) => plane.getState().zoomTo(next)} onFitAll={() => plane.getState().fitAll()} />
        </DockShell>
    );
}
