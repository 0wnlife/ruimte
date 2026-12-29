import { expect, test } from 'bun:test';
import type { MainCanvas } from '@ruimte/contracts';
import { combineTargetsOf } from '@/main-canvas/targets';
import { emptyCanvas } from '../../testing/project-fixtures';

function mainCanvas(id: string, members: [projectId: string, viewId: string][]): MainCanvas {
    return { id, rev: 1, members: members.map(([projectId, viewId], index) => ({ projectId, viewId, x: index * 1000, y: 0 })) };
}

const VIEWS = ['a', 'b', 'c', 'd'].map((id) => emptyCanvas(id, id.toUpperCase()));

test('a canvas goes with the canvases that stand alone and the main canvases of its own project', () => {
    const own = mainCanvas('own', [
        ['shop', 'c'],
        ['shop', 'd']
    ]);
    const mixed = mainCanvas('mixed', [
        ['shop', 'gone'],
        ['api', 'a']
    ]);
    const foreign = mainCanvas('foreign', [
        ['api', 'b'],
        ['api', 'main']
    ]);
    const targets = combineTargetsOf('a', 'shop', VIEWS, [own, mixed, foreign]);

    expect(targets.canvases).toEqual([{ id: 'b', name: 'B' }]);
    expect(targets.mainCanvases).toEqual([own]);
});

test('a canvas is not offered the main canvas it is on', () => {
    const own = mainCanvas('own', [
        ['shop', 'a'],
        ['shop', 'b']
    ]);

    expect(combineTargetsOf('a', 'shop', VIEWS, [own]).mainCanvases).toEqual([]);
});
