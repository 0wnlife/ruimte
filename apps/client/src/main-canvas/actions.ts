import { UNDO_MS } from '@adecore/ui';
import { MAIN_CANVAS_MAX_MEMBERS, type MainCanvas, type MainCanvasChange, type MainCanvasMember } from '@ruimte/contracts';
import i18next from 'i18next';
import { toWorld, visibleRect, type Camera, type Point, type Rect } from '@/canvas-model/math';
import { focusedPlane, planeOf } from '@/main-canvas/camera';
import { cameraAfter, type CanvasDrop } from '@/main-canvas/drop';
import { besideAll, centeredOn, contains, frameOf, placeBeside, shifted } from '@/main-canvas/frames';
import { touches, type HistoryMove, type MadeStep, type StepChoice } from '@/main-canvas/history';
import { contentOfCanvas, framesNow } from '@/main-canvas/members';
import { currentNameOf } from '@/main-canvas/names';
import { combine, join, leave, place, rename, takeApart, type CanvasRef } from '@/main-canvas/rules';
import { savesOf, type MainCanvasSaves } from '@/main-canvas/saves';
import { showMainCanvas } from '@/main-canvas/shown';
import { canJoin } from '@/main-canvas/targets';
import { defaultDocumentStore } from '@/state/document';
import { mainCanvasHolding } from '@/state/main-canvases';
import { placeOf } from '@/state/places';
import { defaultProjectStore } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { auxWindowId } from '@/state/window-target';
import { keyOf } from '@/surface/shortcut-overrides';
import { machineAnswers } from '@/transport/features';
import { pool } from '@/transport/index';
import { holdMemberProject } from '@/workspace/guests';
import { windowWorkspace } from '@/workspace/window';

/* The machine a change is made on and the project the window has, which says whether the person is still here once it is made. */
interface Here {
    saves: MainCanvasSaves;
    projectId: string;
}

function here(): Here | null {
    const connection = windowWorkspace()?.connection;
    const projectId = defaultProjectStore.getState().current?.projectId;

    return connection === undefined || projectId === undefined ? null : { saves: savesOf(connection.endpointId, connection.transport), projectId };
}

/* Whether this window makes and changes main canvases: not an auxiliary one, and not on a machine that keeps none. */
export function offersMainCanvases(): boolean {
    const at = here();

    return at !== null && auxWindowId() === null && machineAnswers(pool.statusOf(at.saves.endpointId), 'canvas.saveMainCanvases');
}

/* The main canvas a canvas stands on. */
export function mainCanvasOf({ projectId, viewId }: CanvasRef): MainCanvas | null {
    return mainCanvasHolding(here()?.saves.list() ?? [], projectId, viewId);
}

function save({ saves, projectId }: Here, work: (mainCanvases: readonly MainCanvas[]) => MainCanvasChange[] | null): Promise<MadeStep | null> {
    const id = defaultDocumentStore.getState().plane?.id;

    return saves.save(work, { projectId, shown: id === undefined ? null : { id, camera: planeOf(id).getState().camera } });
}

/* Shows what a change made, unless the person went to another project or machine while it was on its way. */
function showAfter(saves: MainCanvasSaves, projectId: string, id: string, camera: Camera | null = null): void {
    const now = here();

    if (now?.saves === saves && now.projectId === projectId) {
        showMainCanvas(id, camera);
    }
}

/* The toast that offers a step's Undo, dismissed once the step was taken back another way. */
let offered: { toastId: string; step: MadeStep } | null = null;

/* The toast takes the step back on the machine it was made on, whichever is on screen by then. */
function offerUndo(title: string, saves: MainCanvasSaves, step: MadeStep): void {
    const { plane } = defaultDocumentStore.getState();
    const byKey = focusedPlane() !== null && plane !== null && touches(step, plane.id);
    const toastId = useToasts.getState().show({
        kind: 'success',
        title,
        lifetime: UNDO_MS,
        actions: [
            {
                label: i18next.t('common:action.undo'),
                // The key takes back only the steps of the main canvas that has the focus.
                ...(byKey ? { shortcut: keyOf('undo') } : {}),
                run: () => {
                    useToasts.getState().dismiss(toastId);
                    void move(saves, 'undo', { step });
                }
            }
        ]
    });
    offered = { toastId, step };
}

async function move(saves: MainCanvasSaves, way: HistoryMove, choice: StepChoice): Promise<void> {
    const step = await saves.move(way, choice);

    if (step === null) {
        return;
    }

    if (offered?.step === step) {
        useToasts.getState().dismiss(offered.toastId);
        offered = null;
    }

    if (defaultDocumentStore.getState().plane !== null) {
        return;
    }

    if (way === 'redo') {
        const made = step.changes.find(({ before }) => before === null);

        if (made !== undefined) {
            showAfter(saves, step.projectId, made.id);
        }
    } else if (step.shown !== null && step.changes.some(({ id, after }) => id === step.shown?.id && after === null)) {
        // The step ended the main canvas on screen, which left the grid there.
        showAfter(saves, step.projectId, step.shown.id, step.shown.camera);
    }
}

/* Goes through the steps of the main canvas on screen, so what the key changes is in sight. */
export function moveMainCanvasHistory(way: HistoryMove): void {
    const at = here();
    const on = defaultDocumentStore.getState().plane?.id;

    if (at !== null && on !== undefined) {
        void move(at.saves, way, { on });
    }
}

/* Whether a project on this page has this canvas. One that is not open here is asked nothing: what named the canvas knew it. */
function isThere({ projectId, viewId }: CanvasRef): boolean {
    const place = placeOf(projectId);

    return place === null || place.document.getState().views.some((view) => view.id === viewId && view.kind === 'canvas');
}

/* Whether these are two canvases, in a window that makes main canvases. */
export function canCombine(target: CanvasRef, canvas: CanvasRef): boolean {
    return (target.projectId !== canvas.projectId || target.viewId !== canvas.viewId) && offersMainCanvases() && isThere(target) && isThere(canvas);
}

/* A canvas on its way to a main canvas. Every frame is measured when the person asks, since the project may have left the screen by its turn. */
interface Joining {
    member: CanvasRef;
    frame: Rect;
    /* False for a canvas of a closed project, whose frame is not known until a person opens it. */
    measured: boolean;
    /* The frame of a canvas that stands there already. */
    frameOfOther: (member: MainCanvasMember) => Rect;
}

function joiningOf({ projectId, viewId }: CanvasRef): Joining {
    const content = contentOfCanvas({ projectId, viewId });

    return { member: { projectId, viewId }, frame: frameOf(content), measured: content !== null, frameOfOther: framesNow() };
}

/*
 * Opens the projects of these canvases beside the window's own, so they are measured before they get a place, until the
 * answer is called. Null when all of them are open here, so the caller measures at once and not a moment later.
 */
function holdProjects({ saves }: Here, canvases: readonly CanvasRef[]): Promise<() => void> | null {
    const absent = [...new Set(canvases.map(({ projectId }) => projectId))].filter((projectId) => placeOf(projectId) === null);

    if (absent.length === 0) {
        return null;
    }

    return Promise.all(absent.map((projectId) => holdMemberProject(saves.endpointId, projectId))).then((releases) => () => {
        for (const release of releases) {
            release();
        }
    });
}

/* The changes that put a canvas on this main canvas, with its middle at `spot` when there is room. Null when it cannot go there, and a full one says so. */
function joinChanges(
    mainCanvases: readonly MainCanvas[],
    id: string,
    { member, frame, measured, frameOfOther }: Joining,
    spot: Point | null
): MainCanvasChange[] | null {
    const mainCanvas = mainCanvases.find((candidate) => candidate.id === id);

    if (mainCanvas === undefined || !canJoin(mainCanvas, member)) {
        return null;
    }

    if (mainCanvas.members.length >= MAIN_CANVAS_MAX_MEMBERS) {
        useToasts.getState().show({ kind: 'error', title: i18next.t('canvas:mainCanvas.full', { count: MAIN_CANVAS_MAX_MEMBERS }) });

        return null;
    }

    const others = mainCanvas.members.map(frameOfOther);
    // What a closed project has on its canvas is not known here, so the pointer cannot be in the middle of it.
    const place = spot === null || !measured ? besideAll(frame, others) : placeBeside(frame, centeredOn(frame, spot), others);

    return join(mainCanvases, id, { ...member, ...place });
}

/* Shows the main canvas a canvas went on, also when it stood there already, and offers the way back when a step was made. */
function showJoined(at: Here, canvas: CanvasRef, id: string, step: MadeStep | null, camera: Camera | null = null): void {
    const mainCanvas = mainCanvasHolding(at.saves.list(), canvas.projectId, canvas.viewId);

    if (mainCanvas?.id !== id) {
        return;
    }

    showAfter(at.saves, at.projectId, id, camera);

    if (step !== null) {
        offerUndo(i18next.t('canvas:mainCanvas.combined', { name: currentNameOf(mainCanvas) }), at.saves, step);
    }
}

/*
 * Puts two canvases on one main canvas and shows it. A canvas that stands on a main canvas by the time this is saved takes
 * the other one in there. After a drop the canvas it landed on stays where it is on screen, unless the other one would then
 * be out of sight.
 */
export async function combineCanvases(on: CanvasRef, canvas: CanvasRef, drop: CanvasDrop | null = null): Promise<void> {
    const at = here();

    if (at === null || !canCombine(on, canvas)) {
        return;
    }

    const camera = drop === null ? null : cameraAfter(on.viewId, drop);
    const held = holdProjects(at, [on, canvas]);
    const letGo = held === null ? null : await held;
    const target = joiningOf(on);
    const joining = joiningOf(canvas);
    const spot = drop === null || camera === null || !joining.measured ? null : centeredOn(joining.frame, toWorld(camera, drop.pointer));
    const place = spot === null ? besideAll(joining.frame, [target.frame]) : placeBeside(joining.frame, spot, [target.frame]);
    const inSight = drop !== null && camera !== null && contains(visibleRect(camera, drop.area), shifted(joining.frame, place));
    const made = crypto.randomUUID();
    let id: string = made;
    const step = await save(at, (mainCanvases) => {
        const holding = mainCanvasHolding(mainCanvases, on.projectId, on.viewId);

        if (holding !== null) {
            id = holding.id;

            return joinChanges(mainCanvases, id, joining, null);
        }

        return combine(mainCanvases, made, [
            { ...target.member, x: 0, y: 0 },
            { ...joining.member, ...place }
        ]);
    });

    showJoined(at, canvas, id, step, id === made && inSight ? camera : null);
    letGo?.();
}

/* Puts a canvas on a main canvas and shows it, with its middle at `spot` when there is room, else beside what is there. */
export async function joinMainCanvas(id: string, canvas: CanvasRef, spot: Point | null = null): Promise<void> {
    const at = here();

    if (at === null || !offersMainCanvases()) {
        return;
    }

    const held = holdProjects(at, [canvas]);
    const letGo = held === null ? null : await held;
    const joining = joiningOf(canvas);
    const step = await save(at, (mainCanvases) => joinChanges(mainCanvases, id, joining, spot));

    showJoined(at, canvas, id, step);
    letGo?.();
}

/* The name of a main canvas as it was before a step. */
function nameBefore(step: MadeStep, id: string): string {
    return currentNameOf(step.changes.find((change) => change.id === id)?.before ?? { members: [] });
}

/* Takes a canvas off its main canvas. The canvas itself stays as it is, and so does the project attached to it. */
export async function leaveMainCanvas(member: CanvasRef): Promise<void> {
    const at = here();
    const mainCanvas = at === null ? null : mainCanvasHolding(at.saves.list(), member.projectId, member.viewId);

    if (at === null || mainCanvas === null) {
        return;
    }

    const { id } = mainCanvas;
    const step = await save(at, (mainCanvases) => leave(mainCanvases, id, member));

    if (step !== null) {
        const ended = step.changes.some(({ after }) => after === null);
        offerUndo(i18next.t(ended ? 'canvas:mainCanvas.ended' : 'canvas:mainCanvas.left', { name: nameBefore(step, id) }), at.saves, step);
    }
}

export async function takeMainCanvasApart(id: string): Promise<void> {
    const at = here();

    if (at === null) {
        return;
    }

    const step = await save(at, (mainCanvases) => takeApart(mainCanvases, id));

    if (step !== null) {
        offerUndo(i18next.t('canvas:mainCanvas.takenApart', { name: nameBefore(step, id) }), at.saves, step);
    }
}

export async function renameMainCanvas(id: string, name: string): Promise<void> {
    const at = here();

    if (at !== null) {
        await save(at, (mainCanvases) => rename(mainCanvases, id, name));
    }
}

/* Where a person dragged the frame of a canvas to, on the main canvas on screen. */
export async function placeCanvas(canvas: CanvasRef, spot: Point): Promise<void> {
    const at = here();
    const id = defaultDocumentStore.getState().plane?.id;

    if (at !== null && id !== undefined) {
        await save(at, (mainCanvases) => place(mainCanvases, id, canvas, spot));
    }
}
