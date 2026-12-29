import { isCanvasView } from '@ruimte/contracts';
import type { CaptureAim } from '@/capture/types';
import { viewOfNode } from '@/state/document';
import { viewsOnPage, placeOfNode, cellIdOf } from '@/state/places';
import { nodesOfViewIn } from '@/state/view-nodes';

/* What a page of a browser, known by its node or view id, is to the picker: its node on a canvas, or its own view, whichever project it is of. */
export function aimOfPage(id: string): CaptureAim | null {
    const place = placeOfNode(id);
    const { views } = place.document.getState();

    if (views.some((view) => view.id === id && !isCanvasView(view))) {
        return { kind: 'view', viewId: cellIdOf(id, place) };
    }

    const view = viewOfNode(views, nodesOfViewIn(place), id);

    return view === null ? null : { kind: 'node', viewId: cellIdOf(view.id, place), nodeId: id };
}

function nodeOf(aim: CaptureAim): { kind: string; w: number } | null {
    if (aim.kind !== 'node') {
        return null;
    }

    const placed = viewsOnPage().find(({ cellId }) => cellId === aim.viewId);
    const view = placed?.stores.document.getState().views.find((candidate) => candidate.id === placed.viewId);

    return placed === undefined || view === undefined ? null : (nodesOfViewIn(placed.stores)(view).find((node) => node.id === aim.nodeId) ?? null);
}

/* Whether the aim is a browser node, whose page is captured on its own; a browser view is cut from the window. */
export function aimIsPage(aim: CaptureAim): boolean {
    return nodeOf(aim)?.kind === 'browser';
}

/*
 * How much smaller than laid out a node is drawn now: its drawn width over its own. A node on a canvas
 * zoomed out records at its own size but softer, so the picker suggests zooming in. One for anything else.
 */
export function drawnScaleOf(aim: CaptureAim, drawn: DOMRect | null): number {
    const node = nodeOf(aim);

    if (node === null || drawn === null || node.w <= 0) {
        return 1;
    }

    return drawn.width / node.w;
}

export function sameAim(a: CaptureAim, b: CaptureAim | null): boolean {
    if (b === null) {
        return false;
    }

    if (a.kind === 'window' || b.kind === 'window') {
        return a.kind === b.kind;
    }

    if (a.kind === 'view' || b.kind === 'view') {
        return a.kind === b.kind && a.viewId === b.viewId;
    }

    return a.viewId === b.viewId && a.nodeId === b.nodeId;
}
