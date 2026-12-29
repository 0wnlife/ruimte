import { Button, ContextMenu, DockShell, ErrorBoundary, Icon, IconButton, Menu, PaneBar, Separator, useTopRowSlot, ZoomControls } from '@adecore/ui';
import { canvasFrame, shiftedFrame, type MainCanvas, type MainCanvasGround, type MainCanvasMember } from '@ruimte/contracts';
import clsx from 'clsx';
import { Layers, Plus } from 'lucide-react';
import {
    useLayoutEffect,
    useRef,
    useState,
    type DragEvent as ReactDragEvent,
    type PointerEvent as ReactPointerEvent,
    type ReactNode,
    type RefObject
} from 'react';
import { useTranslation } from 'react-i18next';
import { useStore, type StoreApi } from 'zustand';
import { createTextAction } from '@/action-port/person-actions';
import { groundPlacement, toWorld, type Point, type Rect } from '@/canvas-model/math';
import { Canvas } from '@/canvas/Canvas';
import { PromptStack } from '@/canvas/PromptStack';
import { nodeTakesWheel } from '@/canvas/wheel-owner';
import { cellsMoved, registerCell } from '@/layout/cell-rects';
import { pinScroll } from '@/layout/pin-scroll';
import { joinMainCanvas, leaveMainCanvas } from '@/main-canvas/actions';
import { linkCamera, planeOf, type PlaneState } from '@/main-canvas/camera';
import { canvasJoining } from '@/main-canvas/drop';
import { besideAll } from '@/main-canvas/frames';
import { MainCanvasItems } from '@/main-canvas/MainCanvasItems';
import { canvasKeyOf, frameOfMember, standOf } from '@/main-canvas/members';
import { useNameOfCanvas } from '@/main-canvas/names';
import { nameOfMainCanvas } from '@/main-canvas/rules';
import { useMainCanvas } from '@/main-canvas/use-main-canvases';
import { showFilesOnGround } from '@/project/on-canvas';
import { CanvasFrame } from '@/shell/CanvasFrame';
import { Dock } from '@/shell/Dock';
import { GroundAddItems } from '@/shell/GroundAddItems';
import { cameraLocksOf, liveCanvas, type CanvasState } from '@/state/canvas';
import { currentEndpointId, useEndpointId } from '@/state/current-endpoint';
import { defaultDocumentStore, useDocument } from '@/state/document';
import { ProjectStoresContext } from '@/state/front';
import { cellIdOf, useViewsOnPage, viewsOnPage, workInProject } from '@/state/places';
import { useSettings } from '@/state/settings';
import { reachElsewhere } from '@/state/view-homes';
import { defaultWorkspaceStores } from '@/state/workspace';
import { CellViewContext, type WorkspaceStores } from '@/state/workspace-stores';
import { carriesFilesToShow, dropEffectFor } from '@/surface/canvas/drop';
import { filesOfDrop } from '@/surface/canvas/finder-drop';
import { useWheelCamera } from '@/surface/canvas/use-wheel-camera';
import { CellOverlay } from '@/surface/CellOverlay';
import { useKeyOf } from '@/surface/shortcut-overrides';
import { mayCarryCanvas, setDragging } from '@/surface/view-drag';
import { pool } from '@/transport';
import { machineAnswers, useMachineAnswers } from '@/transport/features';
import { openMemberProject, useMemberPlace } from '@/workspace/guests';

/* The editor of the canvas on the main canvas an element belongs to. */
function canvasUnder(target: EventTarget | null): CanvasState | null {
    const cellId = target instanceof Element ? target.closest<HTMLElement>('[data-split-cell]')?.dataset.cellId : undefined;
    const view = viewsOnPage().find((candidate) => candidate.cellId === cellId);

    return view?.stores.canvases.peek(view.viewId)?.getState() ?? null;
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
    // Whichever project it is of: a canvas with the focus has its project in front.
    const focused = useDocument((state) => state.plane?.focused ?? null);
    const views = useViewsOnPage();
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
        for (const { stores, viewId } of viewsOnPage()) {
            stores.canvases.peek(viewId)?.getState().setPanning(panning);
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
            const canvas = zooming ? null : canvasUnder(event.target);

            return canvas !== null && nodeTakesWheel(canvas, event.target);
        }
    });

    const onDragOver = (event: ReactDragEvent<HTMLElement>): void => {
        if (mayCarryCanvas(event.dataTransfer) && canvasJoining(mainCanvas) !== null) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
        } else if (landsOnGround(event)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = dropEffectFor(event.dataTransfer.effectAllowed);
        }
    };

    const onDrop = (event: ReactDragEvent<HTMLElement>): void => {
        const canvas = canvasJoining(mainCanvas);
        const area = event.currentTarget.getBoundingClientRect();

        if (canvas !== null) {
            event.preventDefault();
            const pointer = { x: event.clientX - area.left, y: event.clientY - area.top };
            void joinMainCanvas(mainCanvas.id, canvas, toWorld(plane.getState().camera, pointer));
        } else if (landsOnGround(event)) {
            event.preventDefault();
            // The person let go of the files there, so what they add goes there also when a canvas had the focus.
            workInProject(defaultWorkspaceStores);
            const at = toWorld(plane.getState().camera, { x: event.clientX - area.left, y: event.clientY - area.top });
            void showFilesOnGround(filesOfDrop(event.dataTransfer, currentEndpointId()), at);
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
                onClose={() => defaultDocumentStore.getState().leavePlane()}
                closeLabel={t('mainCanvas.close')}
                moreActionsLabel={t('mainCanvas.moreActions')}
                container={slot}
                menu={<MainCanvasItems mainCanvas={mainCanvas} />}
            />
            <div ref={areaRef} data-split-grid="" className="relative min-h-0 grow overflow-hidden" onDragOver={onDragOver} onDrop={onDrop}>
                <Ground groundRef={groundRef} plane={plane} mainCanvas={mainCanvas} onPan={setPanning} />
                {mainCanvas.members.map((member) => {
                    const key = canvasKeyOf(member);
                    const at = held[key] ?? member;

                    return (
                        <Member
                            key={key}
                            member={member}
                            name={nameOfCanvas(member)?.canvas ?? t('mainCanvas.unknown')}
                            x={at.x}
                            y={at.y}
                            plane={plane}
                            areaRef={areaRef}
                            onDockHiddenChange={setDockHidden}
                        />
                    );
                })}
                {mainCanvas.ground !== undefined && (
                    <GroundNodes ground={mainCanvas.ground} mainCanvas={mainCanvas} plane={plane} areaRef={areaRef} onDockHiddenChange={setDockHidden} />
                )}
                <CellViewContext.Provider value={mainCanvas.id}>
                    <CellOverlay slot="cell">
                        {focused === null && <PlaneDock plane={plane} onHiddenChange={setDockHidden} />}
                        <PromptStack stackId={mainCanvas.id} views={views} dockShown={!dockHidden} />
                    </CellOverlay>
                </CellViewContext.Provider>
            </div>
        </div>
    );
}

/* Files dropped between the canvases go on the main canvas itself. A canvas under the pointer took them first. */
function landsOnGround(event: ReactDragEvent<HTMLElement>): boolean {
    return !event.defaultPrevented && carriesFilesToShow(event.dataTransfer.types) && machineAnswers(pool.statusOf(currentEndpointId()), 'canvas.makeGround');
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
    // Where the last right-click landed on the main canvas, for what its menu adds.
    const menuPoint = useRef<Point>({ x: 0, y: 0 });
    const [panning, setPanning] = useState(false);
    const keepsNodes = useMachineAnswers(useEndpointId(), 'canvas.makeGround');

    const pointOf = (event: { clientX: number; clientY: number; currentTarget: HTMLElement }): Point => {
        const area = event.currentTarget.getBoundingClientRect();

        return toWorld(plane.getState().camera, { x: event.clientX - area.left, y: event.clientY - area.top });
    };

    const pan = (active: boolean): void => {
        setPanning(active);
        onPan(active);
    };

    const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
        // Nobody works in a canvas then, so what a menu or a panel does is about the window's own project.
        workInProject(defaultWorkspaceStores);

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
                onContextMenu={(event) => {
                    menuPoint.current = pointOf(event);
                }}
                onDoubleClick={(event) => {
                    if (keepsNodes) {
                        void createTextAction(pointOf(event));
                    }
                }}
            />
            <ContextMenu.Popup>
                {keepsNodes && (
                    <>
                        <GroundAddItems at={() => menuPoint.current} />
                        <ContextMenu.Separator />
                    </>
                )}
                <MainCanvasItems mainCanvas={mainCanvas} />
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}

interface GroundNodesProps {
    ground: MainCanvasGround;
    mainCanvas: MainCanvas;
    plane: StoreApi<PlaneState>;
    areaRef: RefObject<HTMLDivElement | null>;
    onDockHiddenChange: (hidden: boolean) => void;
}

/* What stands on the main canvas itself, over the canvases and in no frame. Nothing while it opens, and a card beside the canvases when it does not. */
function GroundNodes({ ground, mainCanvas, ...props }: GroundNodesProps) {
    const { t } = useTranslation(['canvas', 'common']);
    const endpointId = useEndpointId();
    const place = useMemberPlace(ground.projectId);

    if (place.kind === 'open') {
        return (
            <ProjectStoresContext.Provider value={place.stores}>
                <OpenGround {...props} viewId={ground.viewId} stores={place.stores} />
            </ProjectStoresContext.Provider>
        );
    }

    if (place.kind !== 'failed') {
        return null;
    }

    const frame = canvasFrame(null);

    return (
        <PlaneCard
            frame={shiftedFrame(frame, besideAll(frame, mainCanvas.members.map(frameOfMember)))}
            name={t('mainCanvas.ownNodes')}
            plane={props.plane}
            reason={place.reason}
        >
            <Button onClick={() => openMemberProject(endpointId, ground.projectId)}>{t('common:action.retry')}</Button>
        </PlaneCard>
    );
}

function OpenGround({ viewId, stores, ...props }: Omit<DrawnCanvasProps, 'frame' | 'x' | 'y'>) {
    const drawn = useStore(stores.document, (state) => state.plane?.members.includes(viewId) === true);

    return drawn ? <DrawnCanvas {...props} viewId={viewId} stores={stores} x={0} y={0} frame={() => null} /> : null;
}

interface MemberProps {
    member: MainCanvasMember;
    name: string;
    x: number;
    y: number;
    plane: StoreApi<PlaneState>;
    areaRef: RefObject<HTMLDivElement | null>;
    onDockHiddenChange: (hidden: boolean) => void;
}

/* A canvas on the main canvas, drawn from the project attached to it, or a card that says why it is not. */
function Member(props: MemberProps) {
    const { member, name, plane } = props;
    const { t } = useTranslation(['canvas', 'common']);
    const endpointId = useEndpointId();
    const place = useMemberPlace(member.projectId);

    if (place.kind === 'open') {
        return (
            <ProjectStoresContext.Provider value={place.stores}>
                <OpenMember {...props} stores={place.stores} />
            </ProjectStoresContext.Provider>
        );
    }

    if (place.kind === 'gone') {
        return <GoneCard member={member} name={name} plane={plane} />;
    }

    const open = (label: string): ReactNode => <Button onClick={() => openMemberProject(endpointId, member.projectId)}>{label}</Button>;

    return (
        <MemberCard
            member={member}
            name={name}
            plane={plane}
            reason={place.kind === 'closed' ? t('mainCanvas.closed') : place.kind === 'opening' ? t('mainCanvas.opening') : place.reason}
        >
            {place.kind === 'closed' ? open(t('mainCanvas.openProject')) : place.kind === 'failed' ? open(t('common:action.retry')) : null}
        </MemberCard>
    );
}

/* A canvas whose project is open here. */
function OpenMember({ stores, member, name, x, y, plane, areaRef, onDockHiddenChange }: MemberProps & { stores: WorkspaceStores }) {
    const { viewId } = member;
    const { t } = useTranslation('canvas');
    const drawn = useStore(stores.document, (state) => state.plane?.members.includes(viewId) === true);
    // Another reading of where the canvas stands comes with each of these.
    useStore(stores.document, (state) => state.views);

    switch (standOf(viewId, stores)) {
        case 'gone':
            return <GoneCard member={member} name={name} plane={plane} />;
        case 'elsewhere':
            return (
                <MemberCard member={member} name={name} plane={plane} reason={t('mainCanvas.elsewhere')}>
                    <Button onClick={() => reachElsewhere(viewId)}>{t('mainCanvas.show')}</Button>
                </MemberCard>
            );
        case 'here':
            // Drawn once the document gave it an editor, a moment after it joined.
            return drawn ? (
                <DrawnCanvas
                    viewId={viewId}
                    stores={stores}
                    x={x}
                    y={y}
                    plane={plane}
                    areaRef={areaRef}
                    onDockHiddenChange={onDockHiddenChange}
                    frame={(focused) => <CanvasFrame canvas={member} name={name} at={{ x, y }} focused={focused} plane={plane} />}
                />
            ) : null;
    }
}

interface DrawnCanvasProps extends Pick<MemberProps, 'x' | 'y' | 'plane' | 'areaRef' | 'onDockHiddenChange'> {
    viewId: string;
    stores: WorkspaceStores;
    /* What is drawn around it; null for what stands on the main canvas itself. */
    frame: (focused: boolean) => ReactNode;
}

/* A canvas with an editor here, seen through the camera of the main canvas from where it stands. */
function DrawnCanvas({ viewId, stores, x, y, plane, areaRef, onDockHiddenChange, frame }: DrawnCanvasProps) {
    const { t } = useTranslation('shell');
    const cellId = cellIdOf(viewId, stores);
    const focused = useStore(stores.document, (state) => state.plane?.focused === viewId);

    /* The whole main canvas is the box the canvas is measured against and its pages are clipped to. */
    useLayoutEffect(() => {
        registerCell(cellId, areaRef.current);

        return () => registerCell(cellId, null);
    }, [cellId, areaRef]);

    useLayoutEffect(() => {
        const canvas = stores.canvases.peek(viewId);

        return canvas === null ? undefined : linkCamera(plane, canvas, { x, y });
    }, [stores, viewId, plane, x, y]);

    const focus = (): void => {
        stores.document.getState().focusMember(viewId);
    };

    return (
        <CellViewContext.Provider value={viewId}>
            <div
                data-split-cell=""
                data-view-id={viewId}
                data-cell-id={cellId}
                className={clsx('pointer-events-none absolute inset-0', focused && 'z-10')}
                onPointerDownCapture={focus}
                onFocusCapture={focus}
                // A file is dropped without a press, and it goes on this canvas in this project.
                onDropCapture={(event) => {
                    if (carriesFilesToShow(event.dataTransfer.types)) {
                        focus();
                    }
                }}
            >
                <ErrorBoundary label={t('viewHost.failed')} resetKeys={[cellId]}>
                    <Canvas frame={frame(focused)} />
                </ErrorBoundary>
                <CellOverlay slot="cell">{focused && <Dock onHiddenChange={onDockHiddenChange} />}</CellOverlay>
            </div>
        </CellViewContext.Provider>
    );
}

interface MemberCardProps {
    member: MainCanvasMember;
    name: string;
    plane: StoreApi<PlaneState>;
}

/* A canvas this window cannot draw keeps its place, with the reason and the way on. */
function MemberCard({ member, ...props }: MemberCardProps & { reason: string; children: ReactNode }) {
    return <PlaneCard {...props} frame={frameOfMember(member)} />;
}

interface PlaneCardProps {
    frame: Rect;
    name: string;
    plane: StoreApi<PlaneState>;
    reason: string;
    children: ReactNode;
}

/* A card on the main canvas, for what cannot be drawn there. */
function PlaneCard({ frame, name, plane, reason, children }: PlaneCardProps) {
    const camera = useStore(plane, (state) => state.camera);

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
            <p className="text-sm text-text-muted">{reason}</p>
            {children}
        </div>
    );
}

/* The canvas or its project is no longer there. */
function GoneCard(props: MemberCardProps) {
    const { t } = useTranslation('canvas');

    return (
        <MemberCard {...props} reason={t('mainCanvas.gone')}>
            <Button onClick={() => void leaveMainCanvas(props.member)}>{t('mainCanvas.remove')}</Button>
        </MemberCard>
    );
}

/* The zoom of the main canvas itself, where a canvas with the focus has its own dock. */
function PlaneDock({ plane, onHiddenChange }: { plane: StoreApi<PlaneState>; onHiddenChange: (hidden: boolean) => void }) {
    const { t } = useTranslation('shell');
    const zoom = useStore(plane, (state) => state.camera.zoom);
    const autoHide = useSettings((state) => state.dockAutoHide);
    const shortcuts = { zoomReset: useKeyOf('zoom-reset'), fitAll: useKeyOf('fit') };
    const keepsNodes = useMachineAnswers(useEndpointId(), 'canvas.makeGround');

    return (
        <DockShell className="px-4" autoHide={autoHide} onHiddenChange={onHiddenChange}>
            {keepsNodes && (
                <>
                    <Menu.Root>
                        <IconButton icon={Plus} label={t('dock.add')} render={<Menu.Trigger />} />
                        <Menu.Popup side="top" sideOffset={10} align="start">
                            <GroundAddItems />
                        </Menu.Popup>
                    </Menu.Root>
                    <Separator />
                </>
            )}
            <ZoomControls zoom={zoom} shortcuts={shortcuts} onZoomChange={(next) => plane.getState().zoomTo(next)} onFitAll={() => plane.getState().fitAll()} />
        </DockShell>
    );
}
