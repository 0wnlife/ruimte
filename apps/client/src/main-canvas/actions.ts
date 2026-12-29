import { UNDO_MS } from '@adecore/ui';
import { MAIN_CANVAS_MAX_MEMBERS, type MainCanvas, type MainCanvasChange } from '@ruimte/contracts';
import i18next from 'i18next';
import { toWorld, visibleRect, type Camera, type Point } from '@/canvas-model/math';
import { focusedPlane, planeOf } from '@/main-canvas/camera';
import { cameraAfter, type CanvasDrop } from '@/main-canvas/drop';
import { besideAll, centeredOn, contains, frameOf, placeBeside, shifted } from '@/main-canvas/frames';
import type { HistoryMove, MadeStep } from '@/main-canvas/history';
import { contentOfCanvas, frameOfMember } from '@/main-canvas/members';
import { currentNameOf } from '@/main-canvas/names';
import { combine, join, leave, place, rename, takeApart } from '@/main-canvas/rules';
import { savesOf, type MainCanvasSaves } from '@/main-canvas/saves';
import { showMainCanvas } from '@/main-canvas/shown';
import { takesCanvasesOf } from '@/main-canvas/targets';
import { useDocument } from '@/state/document';
import { isMember, mainCanvasHolding } from '@/state/main-canvases';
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
    const toastId = useToasts.getState().show({
        kind: 'success',
        title,
        lifetime: UNDO_MS,
        actions: [
            {
                label: i18next.t('common:action.undo'),
                // The key takes this step back only while the main canvas itself has the focus.
                ...(focusedPlane() === null ? {} : { shortcut: keyOf('undo') }),
                run: () => {
                    useToasts.getState().dismiss(toastId);
                    void move(saves, 'undo', step);
                }
            }
        ]
    });
    offered = { toastId, step };
}

async function move(saves: MainCanvasSaves, way: HistoryMove, only?: MadeStep): Promise<void> {
    const step = await saves.move(way, only);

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

export function moveMainCanvasHistory(way: HistoryMove): void {
    const at = here();

    if (at !== null) {
        void move(at.saves, way);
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

/*
 * Puts two canvases on one main canvas and shows it. A canvas that stands on a main canvas already takes the other one in
 * there. After a drop the canvas it landed on stays where it is on screen, unless the other one would then be out of sight.
 */
export async function combineCanvases(targetId: string, viewId: string, drop: CanvasDrop | null = null): Promise<void> {
    const at = here();

    if (at === null || !canCombine(targetId, viewId)) {
        return;
    }

    const holding = mainCanvasHolding(at.saves.list(), at.projectId, targetId);

    if (holding !== null) {
        await joinMainCanvas(holding.id, viewId);

        return;
    }

    const targetFrame = frameOf(contentOfCanvas(targetId));
    const frame = frameOf(contentOfCanvas(viewId));
    const camera = drop === null ? null : cameraAfter(targetId, drop);
    const spot = drop === null || camera === null ? null : centeredOn(frame, toWorld(camera, drop.pointer));
    const place = spot === null ? besideAll(frame, [targetFrame]) : placeBeside(frame, spot, [targetFrame]);
    const id = crypto.randomUUID();
    const step = await save(at, (mainCanvases) =>
        combine(mainCanvases, id, [
            { projectId: at.projectId, viewId: targetId, x: 0, y: 0 },
            { projectId: at.projectId, viewId, ...place }
        ])
    );

    if (step === null) {
        return;
    }

    const inSight = drop !== null && camera !== null && contains(visibleRect(camera, drop.area), shifted(frame, place));
    showAfter(at.saves, at.projectId, id, inSight ? camera : null);
    sayJoined(at, id, step);
}

function sayJoined({ saves }: Here, id: string, step: MadeStep): void {
    const mainCanvas = saves.list().find((candidate) => candidate.id === id);

    if (mainCanvas !== undefined) {
        offerUndo(i18next.t('canvas:mainCanvas.combined', { name: currentNameOf(mainCanvas) }), saves, step);
    }
}

/* Puts a canvas on a main canvas and shows it, with its middle at `spot` when there is room, else beside what is there. */
export async function joinMainCanvas(id: string, viewId: string, spot: Point | null = null): Promise<void> {
    const at = here();
    const mainCanvas = at === null ? undefined : at.saves.list().find((candidate) => candidate.id === id);

    if (at === null || mainCanvas === undefined || !offersMainCanvases()) {
        return;
    }

    if (mainCanvas.members.some((member) => isMember(member, at.projectId, viewId))) {
        showMainCanvas(id);

        return;
    }

    if (!takesCanvasesOf(mainCanvas, at.projectId)) {
        return;
    }

    if (mainCanvas.members.length >= MAIN_CANVAS_MAX_MEMBERS) {
        useToasts.getState().show({ kind: 'error', title: i18next.t('canvas:mainCanvas.full', { count: MAIN_CANVAS_MAX_MEMBERS }) });

        return;
    }

    const frame = frameOf(contentOfCanvas(viewId));
    const others = mainCanvas.members.map(frameOfMember);
    const place = spot === null ? besideAll(frame, others) : placeBeside(frame, centeredOn(frame, spot), others);
    const step = await save(at, (mainCanvases) => join(mainCanvases, id, { projectId: at.projectId, viewId, ...place }));

    if (step !== null) {
        showAfter(at.saves, at.projectId, id);
        sayJoined(at, id, step);
    }
}

/* Takes a canvas off its main canvas. The canvas itself stays as it is, and so does the project attached to it. */
export async function leaveMainCanvas(member: { projectId: string; viewId: string }): Promise<void> {
    const at = here();
    const mainCanvas = at === null ? null : mainCanvasHolding(at.saves.list(), member.projectId, member.viewId);

    if (at === null || mainCanvas === null) {
        return;
    }

    const name = currentNameOf(mainCanvas);
    const step = await save(at, (mainCanvases) => leave(mainCanvases, member));

    if (step !== null) {
        const ended = step.changes.some(({ after }) => after === null);
        offerUndo(i18next.t(ended ? 'canvas:mainCanvas.ended' : 'canvas:mainCanvas.left', { name }), at.saves, step);
    }
}

export async function takeMainCanvasApart(id: string): Promise<void> {
    const at = here();
    const mainCanvas = at === null ? undefined : at.saves.list().find((candidate) => candidate.id === id);

    if (at === null || mainCanvas === undefined) {
        return;
    }

    const name = currentNameOf(mainCanvas);
    const step = await save(at, (mainCanvases) => takeApart(mainCanvases, id));

    if (step !== null) {
        offerUndo(i18next.t('canvas:mainCanvas.takenApart', { name }), at.saves, step);
    }
}

export async function renameMainCanvas(id: string, name: string): Promise<void> {
    const at = here();

    if (at !== null) {
        await save(at, (mainCanvases) => rename(mainCanvases, id, name));
    }
}

/* Where a person dragged the frame of a canvas to. */
export async function placeCanvas(viewId: string, spot: Point): Promise<void> {
    const at = here();

    if (at !== null) {
        await save(at, (mainCanvases) => place(mainCanvases, { projectId: at.projectId, viewId }, spot));
    }
}
