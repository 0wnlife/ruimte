import { isCanvasView, type NodeRunsIn, type ProjectView } from '@ruimte/contracts';

/*
 * After the machine refused a save because a node cannot run in the project it names, puts the project of
 * every node back where the last save left it. The machine refuses the whole document, so without that every
 * later save would be refused too. Answers whether anything moved.
 */
export function restorePlacements(
    base: readonly ProjectView[],
    screen: readonly ProjectView[],
    put: (nodeId: string, runsIn: NodeRunsIn | null | undefined) => void
): boolean {
    const before = new Map<string, NodeRunsIn | null | undefined>();
    for (const view of base) {
        if (isCanvasView(view)) {
            view.nodes.forEach((node) => before.set(node.id, node.runsIn));
        }
    }
    let restored = false;
    for (const view of screen) {
        if (!isCanvasView(view)) {
            continue;
        }
        for (const node of view.nodes) {
            const was = before.get(node.id);
            if (node.runsIn !== undefined && (node.runsIn?.projectId ?? null) !== (was?.projectId ?? null)) {
                put(node.id, was);
                restored = true;
            }
        }
    }
    return restored;
}
