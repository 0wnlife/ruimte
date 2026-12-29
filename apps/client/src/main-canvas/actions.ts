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
import { combine, join, leave, place, rename, takeApart } from '@/main-canvas/rules';
import { savesOf, type MainCanvasSaves } from '@/main-canvas/saves';
import { showMainCanvas } from '@/main-canvas/shown';
import { canJoin, takesCanvasesOf } from '@/main-canvas/targets';
import { useDocument } from '@/state/document';
import { mainCanvasHolding } from '@/state/main-canvases';
import { useProject } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { auxWindowId } from '@/state/window-target';
import { keyOf } from '@/surface/shortcut-overrides';
import { machineAnswers } from '@/transport/features';
import { pool } from '@/transport/index';
import { windowWorkspace } from '@/workspace/window';

/* The machine and the project a change is about: the ones on screen. */
interface Here {
    saves: MainCanvasSaves;
    projectId: string;
}

function here(): Here | null {
    const connection = windowWorkspace()?.connection;
    const projectId = useProject.getState().current?.projectId;

    return connection === undefined || projectId === undefined ? null : { saves: savesOf(connection.endpointId, connection.transport), projectId };
}

/* Whether this window makes and changes main canvases: not an auxiliary one, and not on a machine that keeps none. */
export function offersMainCanvases(): boolean {
    const at = here();

    return at !== null && auxWindowId() === null && machineAnswers(pool.statusOf(at.saves.endpointId), 'canvas.saveMainCanvases');
}

/* The main canvas a canvas of the open project stands on. */
export function mainCanvasOf(viewId: string): MainCanvas | null {
    const at = here();

    return at === null ? null : mainCanvasHolding(at.saves.list(), at.projectId, viewId);
}

function save({ saves, projectId }: Here, work: (mainCanvases: readonly MainCanvas[]) => MainCanvasChange[] | null): Promise<MadeStep | null> {
    const id = useDocument.getState().plane?.id;

    return saves.save(work, { projectId, shown: id === undefined ? null : { id, camera: planeOf(id).getState().camera } });
}

/* Shows what a change made, unless the person went to another project or machine while it was on its way, or it has no canvas of this one. */
function showAfter(saves: MainCanvasSaves, projectId: string, id: string, camera: Camera | null = null): void {
    const now = here();
    const mainCanvas = saves.list().find((candidate) => candidate.id === id);

    if (now?.saves === saves && now.projectId === projectId && mainCanvas?.members.some((member) => member.projectId === projectId) === true) {
        showMainCanvas(id, camera);
    }
}

/* The toast that offers a step's Undo, dismissed once the step was taken back another way. */
let offered: { toastId: string; step: MadeStep } | null = null;

/* The toast takes the step back on the machine it was made on, whichever is on screen by then. */
function offerUndo(title: string, saves: MainCanvasSaves, step: MadeStep): void {
    const { plane } = useDocument.getState();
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

    if (useDocument.getState().plane !== null) {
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
    const on = useDocument.getState().plane?.id;

    if (at !== null && on !== undefined) {
        void move(at.saves, way, { on });
    }
}

/* Whether these are two canvases of the open project, in a window that makes main canvases, and the one combined with takes the other. */
export function canCombine(targetId: string, viewId: string): boolean {
    const { views } = useDocument.getState();
    const at = here();

    if (at === null || targetId === viewId || !offersMainCanvases()) {
        return false;
    }

    const holding = mainCanvasHolding(at.saves.list(), at.projectId, targetId);

    return (
        (holding === null || takesCanvasesOf(holding, at.projectId)) &&
        [targetId, viewId].every((id) => views.some((view) => view.id === id && view.kind === 'canvas'))
    );
}

/* A canvas on its way to a main canvas. Every frame is measured when the person asks, since the project may have left the screen by its turn. */
interface Joining {
    member: { projectId: string; viewId: string };
    frame: Rect;
    /* The frame of a canvas that stands there already. */
    frameOfOther: (member: MainCanvasMember) => Rect;
}

function joiningOf(at: Here, viewId: string): Joining {
    return { member: { projectId: at.projectId, viewId }, frame: frameOf(contentOfCanvas(viewId)), frameOfOther: framesNow() };
}

/* The changes that put a canvas on this main canvas, with its middle at `spot` when there is room. Null when it cannot go there, and a full one says so. */
function joinChanges(mainCanvases: readonly MainCanvas[], id: string, { member, frame, frameOfOther }: Joining, spot: Point | null): MainCanvasChange[] | null {
    const mainCanvas = mainCanvases.find((candidate) => candidate.id === id);

    if (mainCanvas === undefined || !canJoin(mainCanvas, member.projectId, member.viewId)) {
        return null;
    }

    if (mainCanvas.members.length >= MAIN_CANVAS_MAX_MEMBERS) {
        useToasts.getState().show({ kind: 'error', title: i18next.t('canvas:mainCanvas.full', { count: MAIN_CANVAS_MAX_MEMBERS }) });

        return null;
    }

    const others = mainCanvas.members.map(frameOfOther);
    const place = spot === null ? besideAll(frame, others) : placeBeside(frame, centeredOn(frame, spot), others);

    return join(mainCanvases, id, { ...member, ...place });
}

/* Shows the main canvas a canvas went on, also when it stood there already, and offers the way back when a step was made. */
function showJoined(at: Here, viewId: string, id: string, step: MadeStep | null, camera: Camera | null = null): void {
    const mainCanvas = mainCanvasHolding(at.saves.list(), at.projectId, viewId);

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
export async function combineCanvases(targetId: string, viewId: string, drop: CanvasDrop | null = null): Promise<void> {
    const at = here();

    if (at === null || !canCombine(targetId, viewId)) {
        return;
    }

    const target = joiningOf(at, targetId);
    const joining = joiningOf(at, viewId);
    const camera = drop === null ? null : cameraAfter(targetId, drop);
    const spot = drop === null || camera === null ? null : centeredOn(joining.frame, toWorld(camera, drop.pointer));
    const place = spot === null ? besideAll(joining.frame, [target.frame]) : placeBeside(joining.frame, spot, [target.frame]);
    const inSight = drop !== null && camera !== null && contains(visibleRect(camera, drop.area), shifted(joining.frame, place));
    const made = crypto.randomUUID();
    let id: string = made;
    const step = await save(at, (mainCanvases) => {
        const holding = mainCanvasHolding(mainCanvases, at.projectId, targetId);

        if (holding !== null) {
            id = holding.id;

            return joinChanges(mainCanvases, id, joining, null);
        }

        return combine(mainCanvases, made, [
            { ...target.member, x: 0, y: 0 },
            { ...joining.member, ...place }
        ]);
    });

    showJoined(at, viewId, id, step, id === made && inSight ? camera : null);
}

/* Puts a canvas on a main canvas and shows it, with its middle at `spot` when there is room, else beside what is there. */
export async function joinMainCanvas(id: string, viewId: string, spot: Point | null = null): Promise<void> {
    const at = here();

    if (at === null || !offersMainCanvases()) {
        return;
    }

    const joining = joiningOf(at, viewId);
    const step = await save(at, (mainCanvases) => joinChanges(mainCanvases, id, joining, spot));

    showJoined(at, viewId, id, step);
}

/* The name of a main canvas as it was before a step. */
function nameBefore(step: MadeStep, id: string): string {
    return currentNameOf(step.changes.find((change) => change.id === id)?.before ?? { members: [] });
}

/* Takes a canvas off its main canvas. The canvas itself stays as it is, and so does the project attached to it. */
export async function leaveMainCanvas(member: { projectId: string; viewId: string }): Promise<void> {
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
export async function placeCanvas(viewId: string, spot: Point): Promise<void> {
    const at = here();
    const id = useDocument.getState().plane?.id;

    if (at !== null && id !== undefined) {
        await save(at, (mainCanvases) => place(mainCanvases, id, { projectId: at.projectId, viewId }, spot));
    }
}
