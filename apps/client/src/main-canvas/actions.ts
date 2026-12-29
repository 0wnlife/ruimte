import { UNDO_MS } from '@adecore/ui';
import { MAIN_CANVAS_MAX_MEMBERS, type MainCanvas, type MainCanvasChange } from '@ruimte/contracts';
import i18next from 'i18next';
import { isMeasured, toWorld, visibleRect, type Camera, type Point, type Rect } from '@/canvas-model/math';
import { focusedPlane } from '@/main-canvas/camera';
import { besideAll, frameOf, placeBeside, shifted } from '@/main-canvas/frames';
import { MainCanvasHistory, type HistoryMove } from '@/main-canvas/history';
import { contentOfCanvas, frameOfMember } from '@/main-canvas/members';
import { currentNameOf } from '@/main-canvas/names';
import { combine, join, leave, place, rename, stepOf, takeApart, type MainCanvasStep } from '@/main-canvas/rules';
import { showMainCanvas } from '@/main-canvas/shown';
import { loadedCanvas } from '@/state/canvas';
import { useDocument } from '@/state/document';
import { isMember, mainCanvasesOf, mainCanvasHolding, saveMainCanvases, useMainCanvases } from '@/state/main-canvases';
import { useProject } from '@/state/project';
import { toastFailure, useToasts } from '@/state/toasts';
import { auxWindowId } from '@/state/window-target';
import { keyOf } from '@/surface/shortcut-overrides';
import type { Transport } from '@/transport-api/transport';
import { machineAnswers } from '@/transport/features';
import { pool } from '@/transport/index';
import { windowWorkspace } from '@/workspace/window';

/* The machine and the project a change is about: the ones on screen. */
interface Here {
    endpointId: string;
    transport: Transport;
    projectId: string;
}

function here(): Here | null {
    const connection = windowWorkspace()?.connection;
    const projectId = useProject.getState().current?.projectId;

    return connection === undefined || projectId === undefined ? null : { endpointId: connection.endpointId, transport: connection.transport, projectId };
}

function listOf({ endpointId }: Here): readonly MainCanvas[] {
    return mainCanvasesOf(useMainCanvases.getState(), endpointId);
}

/* Whether this window makes and changes main canvases: not an auxiliary one, and not on a machine that keeps none. */
export function offersMainCanvases(): boolean {
    const at = here();

    return at !== null && auxWindowId() === null && machineAnswers(pool.statusOf(at.endpointId), 'canvas.saveMainCanvases');
}

/* The main canvas a canvas of the open project stands on. */
export function mainCanvasOf(viewId: string): MainCanvas | null {
    const at = here();

    return at === null ? null : mainCanvasHolding(listOf(at), at.projectId, viewId);
}

const histories = new Map<string, MainCanvasHistory>();

function historyOf(endpointId: string): MainCanvasHistory {
    let history = histories.get(endpointId);

    if (history === undefined) {
        history = new MainCanvasHistory();
        histories.set(endpointId, history);
    }

    return history;
}

/* One save at a time, each worked out on what the one before it left, so two quick moves never meet as a conflict. */
let saving: Promise<unknown> = Promise.resolve();

function inTurn<Result>(run: () => Promise<Result>): Promise<Result> {
    const next = saving.then(run, run);
    saving = next.catch(() => null);

    return next;
}

/* Saves what `work` makes of the list, as one step to undo. Null when there was nothing to save or it failed, which is said here. */
function save(at: Here, work: (mainCanvases: readonly MainCanvas[]) => MainCanvasChange[] | null): Promise<MainCanvasStep | null> {
    return inTurn(async () => {
        const mainCanvases = listOf(at);
        const changes = work(mainCanvases);

        if (changes === null) {
            return null;
        }

        try {
            await saveMainCanvases(at.endpointId, at.transport, changes);
        } catch (e) {
            toastFailure(i18next.t('canvas:mainCanvas.saveFailed'), e);

            return null;
        }

        const step = stepOf(mainCanvases, changes);
        historyOf(at.endpointId).add(step);

        return step;
    });
}

/* The toast that offers a step's Undo, dismissed once the step was taken back another way. */
let offered: { toastId: string; step: MainCanvasStep } | null = null;

function offerUndo(title: string, step: MainCanvasStep): void {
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
                    void move('undo', step);
                }
            }
        ]
    });
    offered = { toastId, step };
}

/* Takes back or repeats a step, the newest one unless a toast names its own. */
async function move(way: HistoryMove, only?: MainCanvasStep): Promise<void> {
    const at = here();

    if (at === null) {
        return;
    }

    const step = await inTurn(async () => {
        const history = historyOf(at.endpointId);
        const taken = history.take(way, listOf(at), only);

        if (taken.kind === 'overtaken') {
            useToasts.getState().show({
                kind: 'error',
                title: i18next.t(way === 'undo' ? 'canvas:mainCanvas.undoFailed' : 'canvas:mainCanvas.redoFailed'),
                description: i18next.t('canvas:mainCanvas.overtaken')
            });
        }

        if (taken.kind !== 'changes') {
            return null;
        }

        try {
            await saveMainCanvases(at.endpointId, at.transport, taken.changes);
        } catch (e) {
            toastFailure(i18next.t(way === 'undo' ? 'canvas:mainCanvas.undoFailed' : 'canvas:mainCanvas.redoFailed'), e);

            return null;
        }

        history.moved(way, taken.step);

        return taken.step;
    });

    if (step === null) {
        return;
    }

    if (offered?.step === step) {
        useToasts.getState().dismiss(offered.toastId);
        offered = null;
    }

    // Taking a main canvas apart left the grid on screen, so undoing that puts it back there.
    const back = step.find(({ before, after }) => (way === 'undo' ? after === null && before !== null : before === null && after !== null));

    if (back !== undefined && useDocument.getState().plane === null) {
        showMainCanvas(back.id);
    }
}

export function moveMainCanvasHistory(way: HistoryMove): void {
    void move(way);
}

/* Where a canvas was dropped, in pixels of the area the main canvas fills. */
export interface CanvasDrop {
    pointer: Point;
    /* The corner of the cell of the canvas it was dropped on. */
    cell: Point;
    area: { w: number; h: number };
}

/* The middle of the frame goes to the point. */
function centeredOn(frame: Rect, point: Point): Point {
    return { x: point.x - frame.x - frame.w / 2, y: point.y - frame.y - frame.h / 2 };
}

function contains(outer: Rect, inner: Rect): boolean {
    return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

/* Whether these are two canvases of the open project, in a window that makes main canvases. */
export function canCombine(targetId: string, viewId: string): boolean {
    const { views } = useDocument.getState();

    return targetId !== viewId && offersMainCanvases() && [targetId, viewId].every((id) => views.some((view) => view.id === id && view.kind === 'canvas'));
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

    const holding = mainCanvasHolding(listOf(at), at.projectId, targetId);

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
    showMainCanvas(id, inSight ? camera : null);
    sayJoined(at, id, step);
}

/* The camera that leaves the canvas dropped on where it stands on screen, as the first one of its main canvas. */
function cameraAfter(viewId: string, { cell }: CanvasDrop): Camera | null {
    const canvas = loadedCanvas(viewId);

    if (canvas === null || !isMeasured(canvas.viewport)) {
        return null;
    }

    return { ...canvas.camera, x: canvas.camera.x + cell.x, y: canvas.camera.y + cell.y };
}

function sayJoined(at: Here, id: string, step: MainCanvasStep): void {
    const mainCanvas = listOf(at).find((candidate) => candidate.id === id);

    if (mainCanvas !== undefined) {
        offerUndo(i18next.t('canvas:mainCanvas.combined', { name: currentNameOf(mainCanvas) }), step);
    }
}

/* Puts a canvas on a main canvas and shows it, with its middle at `spot` when there is room, else beside what is there. */
export async function joinMainCanvas(id: string, viewId: string, spot: Point | null = null): Promise<void> {
    const at = here();
    const mainCanvas = at === null ? undefined : listOf(at).find((candidate) => candidate.id === id);

    if (at === null || mainCanvas === undefined || !offersMainCanvases()) {
        return;
    }

    if (mainCanvas.members.some((member) => isMember(member, at.projectId, viewId))) {
        showMainCanvas(id);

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
        showMainCanvas(id);
        sayJoined(at, id, step);
    }
}

/* Takes a canvas off its main canvas. The canvas itself stays as it is, and so does the project attached to it. */
export async function leaveMainCanvas(member: { projectId: string; viewId: string }): Promise<void> {
    const at = here();
    const mainCanvas = at === null ? null : mainCanvasHolding(listOf(at), member.projectId, member.viewId);

    if (at === null || mainCanvas === null) {
        return;
    }

    const name = currentNameOf(mainCanvas);
    const step = await save(at, (mainCanvases) => leave(mainCanvases, member));

    if (step !== null) {
        const ended = step.some(({ after }) => after === null);
        offerUndo(i18next.t(ended ? 'canvas:mainCanvas.ended' : 'canvas:mainCanvas.left', { name }), step);
    }
}

export async function takeMainCanvasApart(id: string): Promise<void> {
    const at = here();
    const mainCanvas = at === null ? undefined : listOf(at).find((candidate) => candidate.id === id);

    if (at === null || mainCanvas === undefined) {
        return;
    }

    const name = currentNameOf(mainCanvas);
    const step = await save(at, (mainCanvases) => takeApart(mainCanvases, id));

    if (step !== null) {
        offerUndo(i18next.t('canvas:mainCanvas.takenApart', { name }), step);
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
