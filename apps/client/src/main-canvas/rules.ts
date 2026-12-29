import {
    MAIN_CANVAS_MAX_MEMBERS,
    MAIN_CANVAS_MIN_MEMBERS,
    type MainCanvas,
    type MainCanvasChange,
    type MainCanvasContent,
    type MainCanvasMember
} from '@ruimte/contracts';
import i18next from 'i18next';
import type { Point } from '@/canvas-model/math';
import { isMember, mainCanvasHolding } from '@/state/main-canvases';
import { same } from '@/state/same';

/*
 * What joining, leaving, moving and taking apart do to the main canvases of a machine. Every rule answers the changes
 * one save makes, all of them or none, so a canvas that goes from one main canvas to another is never in both.
 */

/* A canvas by the project it is stored in; a view id alone names none. */
export type CanvasRef = Pick<MainCanvasMember, 'projectId' | 'viewId'>;

type MainCanvases = readonly MainCanvas[];

/* What a person decides about a main canvas. Its ground is the machine's, so getting one is no change that stands in the way of an undo. */
function contentOf({ id: _id, rev: _rev, ground: _ground, ...content }: MainCanvas): MainCanvasContent {
    return content;
}

function changeOf(current: MainCanvas, content: MainCanvasContent | null): MainCanvasChange {
    return { id: current.id, baseRev: current.rev, content };
}

/*
 * Takes these canvases off every main canvas they are on. One canvas needs no main canvas, so a main canvas that keeps
 * fewer than two ends.
 */
function leaving(mainCanvases: MainCanvases, canvases: readonly CanvasRef[]): MainCanvasChange[] {
    return mainCanvases.flatMap((mainCanvas) => {
        const members = mainCanvas.members.filter((member) => !canvases.some((canvas) => isMember(member, canvas.projectId, canvas.viewId)));

        if (members.length === mainCanvas.members.length) {
            return [];
        }

        return [changeOf(mainCanvas, members.length < MAIN_CANVAS_MIN_MEMBERS ? null : { ...contentOf(mainCanvas), members })];
    });
}

/* A new main canvas, of canvases that leave the one they are on for it. */
export function combine(mainCanvases: MainCanvases, id: string, members: MainCanvasMember[]): MainCanvasChange[] {
    return [...leaving(mainCanvases, members), { id, baseRev: null, content: { members } }];
}

/* A canvas onto a main canvas, off the one it was on. Null when it is there already, or when the main canvas is full. */
export function join(mainCanvases: MainCanvases, id: string, member: MainCanvasMember): MainCanvasChange[] | null {
    const target = mainCanvases.find((mainCanvas) => mainCanvas.id === id);

    if (
        target === undefined ||
        target.members.length >= MAIN_CANVAS_MAX_MEMBERS ||
        target.members.some((held) => isMember(held, member.projectId, member.viewId))
    ) {
        return null;
    }

    return [...leaving(mainCanvases, [member]), changeOf(target, { ...contentOf(target), members: [...target.members, member] })];
}

/* A canvas off this main canvas; null when it is not on it, so one that moved to another meanwhile stays there. */
export function leave(mainCanvases: MainCanvases, id: string, canvas: CanvasRef): MainCanvasChange[] | null {
    const changes = leaving(
        mainCanvases.filter((mainCanvas) => mainCanvas.id === id),
        [canvas]
    );

    return changes.length === 0 ? null : changes;
}

/* Where the canvas stands on this main canvas; null when it stands there already or is no longer on it. */
export function place(mainCanvases: MainCanvases, id: string, canvas: CanvasRef, at: Point): MainCanvasChange[] | null {
    const mainCanvas = mainCanvases.find((candidate) => candidate.id === id);
    const member = mainCanvas?.members.find((held) => isMember(held, canvas.projectId, canvas.viewId));

    if (mainCanvas === undefined || member === undefined || (member.x === at.x && member.y === at.y)) {
        return null;
    }

    const members = mainCanvas.members.map((held) => (held === member ? { ...held, x: at.x, y: at.y } : held));

    return [changeOf(mainCanvas, { ...contentOf(mainCanvas), members })];
}

/* An empty name hands the naming back to the canvases on it. */
export function rename(mainCanvases: MainCanvases, id: string, name: string): MainCanvasChange[] | null {
    const mainCanvas = mainCanvases.find((candidate) => candidate.id === id);
    const wanted = name.trim();

    if (mainCanvas === undefined || (mainCanvas.name ?? '') === wanted) {
        return null;
    }

    const { name: _name, ...unnamed } = mainCanvas;

    return [changeOf(mainCanvas, contentOf(wanted === '' ? unnamed : { ...unnamed, name: wanted }))];
}

export function takeApart(mainCanvases: MainCanvases, id: string): MainCanvasChange[] | null {
    const mainCanvas = mainCanvases.find((candidate) => candidate.id === id);

    return mainCanvas === undefined ? null : [changeOf(mainCanvas, null)];
}

/* What one save did, by main canvas; null is a main canvas that is not there. */
export type MainCanvasStep = readonly { id: string; before: MainCanvasContent | null; after: MainCanvasContent | null }[];

export function stepOf(mainCanvases: MainCanvases, changes: readonly MainCanvasChange[]): MainCanvasStep {
    return changes.map(({ id, content }) => {
        const current = mainCanvases.find((mainCanvas) => mainCanvas.id === id);

        return { id, before: current === undefined ? null : contentOf(current), after: content };
    });
}

export function reversed(step: MainCanvasStep): MainCanvasStep {
    return step.map(({ id, before, after }) => ({ id, before: after, after: before }));
}

/*
 * The changes that take a step back. Null when something else changed one of its main canvases since, or one of its
 * canvases stands somewhere else now: undoing it would take that away.
 */
export function undoing(mainCanvases: MainCanvases, step: MainCanvasStep): MainCanvasChange[] | null {
    const changes: MainCanvasChange[] = [];
    const own = new Set(step.map(({ id }) => id));

    for (const { id, before, after } of step) {
        const current = mainCanvases.find((mainCanvas) => mainCanvas.id === id);

        if (!same(current === undefined ? null : contentOf(current), after)) {
            return null;
        }

        const taken = before?.members.some((member) => {
            const holding = mainCanvasHolding(mainCanvases, member.projectId, member.viewId);

            return holding !== null && !own.has(holding.id);
        });

        if (taken === true) {
            return null;
        }

        if (current !== undefined) {
            changes.push(changeOf(current, before));
        } else if (before !== null) {
            changes.push({ id, baseRev: null, content: before });
        }
    }

    return changes;
}

/* What the canvases of a main canvas are called: the canvas, and the project attached to it. */
export type NameOfCanvas = (canvas: CanvasRef) => { project: string; canvas: string } | null;

/*
 * The name a person gave, else the attached projects in order of joining, or the canvases when they all have the same one.
 * Canvases whose project is gone have no name, and a main canvas of only those says what it is.
 */
export function nameOfMainCanvas(mainCanvas: Pick<MainCanvas, 'name' | 'members'>, nameOf: NameOfCanvas): string {
    if (mainCanvas.name !== undefined) {
        return mainCanvas.name;
    }

    const names = mainCanvas.members.flatMap((member) => nameOf(member) ?? []);
    const oneProject = new Set(mainCanvas.members.map((member) => member.projectId)).size === 1;

    return [...new Set(names.map(({ project, canvas }) => (oneProject ? canvas : project)))].join(' + ') || i18next.t('canvas:mainCanvas.unnamed');
}
