import { isCanvasView, type ProjectNode, type ProjectView } from '@ruimte/contracts';
import type { CanvasParts } from '@/registry/export-kinds';
import { loadedCanvas } from '@/state/canvas';
import { hiddenIn } from '@/state/canvas-model';
import { nodesOfViewIn } from '@/state/view-nodes';
import type { WorkspaceStores } from '@/state/workspace-stores';

const NOTHING: CanvasParts = { nodes: [], edges: [], texts: [], lines: [] };

/*
 * What a canvas view draws, its nodes back to front, as its editor in `canvases` holds it while it is on screen, else as
 * the document has it, whatever is in sight; what a collapsed group hides stays out, as on the canvas. Empty for any
 * other kind of view.
 */
export function canvasParts(view: ProjectView, { canvases }: Pick<WorkspaceStores, 'canvases'>): CanvasParts {
    if (!isCanvasView(view)) {
        return NOTHING;
    }

    const live = loadedCanvas(view.id, canvases);
    const nodes = nodesOfViewIn({ canvases })(view);
    const texts = live === null ? view.texts : Object.values(live.texts);
    const lines = live === null ? (view.lines ?? []) : Object.values(live.lines);
    // An editor on screen keeps what its collapsed groups hide; the document is worked out the same way.
    const hidden =
        live?.hidden ??
        hiddenIn(
            Object.fromEntries(nodes.map((node) => [node.id, node])),
            Object.fromEntries(texts.map((text) => [text.id, text])),
            Object.fromEntries(lines.map((line) => [line.id, line]))
        );
    const shown = <T extends { id: string }>(items: readonly T[]): readonly T[] => items.filter(({ id }) => !hidden.has(id));

    return { nodes: shown(nodes), edges: live?.edges ?? view.edges, texts: shown(texts), lines: shown(lines) };
}

/* Some nodes of a canvas name nodes alone, so no text and no drawn line comes with them. */
export function selectedParts(view: ProjectView, nodes: readonly ProjectNode[], place: Pick<WorkspaceStores, 'canvases'>): CanvasParts {
    return { nodes, edges: canvasParts(view, place).edges, texts: [], lines: [] };
}
