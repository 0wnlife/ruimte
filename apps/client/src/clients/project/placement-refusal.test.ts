import { expect, test } from 'bun:test';
import type { ProjectCanvasView, ProjectNode } from '@ruimte/contracts';
import { restorePlacements } from './placement-refusal';

function canvas(...nodes: ProjectNode[]): ProjectCanvasView {
    return { kind: 'canvas', id: 'main', name: 'Main', nodes, texts: [], edges: [], layouts: [] };
}

function node(id: string, runsIn?: ProjectNode['runsIn']): ProjectNode {
    return { id, kind: 'chat', title: id, x: 0, y: 0, w: 100, h: 100, ...(runsIn === undefined ? {} : { runsIn }) };
}

test('a refused project goes back to what the last save had, and a node that kept its own is left alone', () => {
    const put: Array<[string, unknown]> = [];
    const base = [canvas(node('a', { projectId: 'q' }), node('b'), node('c', { projectId: 'q' }))];
    const screen = [
        canvas(node('a', { projectId: 'r' }), node('b', { projectId: 'q' }), node('c', { projectId: 'q', name: 'Q' }), node('d', { projectId: 'q' }))
    ];
    expect(restorePlacements(base, screen, (nodeId, runsIn) => put.push([nodeId, runsIn]))).toBe(true);
    expect(put).toEqual([
        ['a', { projectId: 'q' }],
        ['b', undefined],
        ['d', undefined]
    ]);
    expect(restorePlacements(base, base, () => undefined)).toBe(false);
});
