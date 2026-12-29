import { expect, test } from 'bun:test';
import { projectSidebarViews, type MainCanvas } from '@ruimte/contracts';
import { canvasesListed, canvasesOnPage, combineTargetsOf } from '@/main-canvas/targets';
import { emptyCanvas, projectSummary } from '../../testing/project-fixtures';

function mainCanvas(id: string, members: [projectId: string, viewId: string][]): MainCanvas {
    return { id, rev: 1, members: members.map(([projectId, viewId], index) => ({ projectId, viewId, x: index * 1000, y: 0 })) };
}

const VIEWS = new Map([
    ['shop', ['a', 'b', 'c', 'd'].map((id) => emptyCanvas(id, id.toUpperCase()))],
    ['api', ['a', 'main'].map((id) => emptyCanvas(id, `Api ${id}`))]
]);

test('a canvas goes with every canvas that stands alone and every main canvas it is not on, whichever project they are of', () => {
    const own = mainCanvas('own', [
        ['shop', 'c'],
        ['shop', 'd']
    ]);
    const other = mainCanvas('other', [
        ['api', 'b'],
        ['api', 'main']
    ]);
    const targets = combineTargetsOf({ projectId: 'shop', viewId: 'a' }, canvasesOnPage(VIEWS), [own, other]);

    expect(targets.canvases).toEqual([
        { projectId: 'shop', viewId: 'b', name: 'B' },
        { projectId: 'api', viewId: 'a', name: 'Api a' }
    ]);
    expect(targets.mainCanvases).toEqual([own, other]);
});

test('a canvas is not offered the main canvas it is on, and one of another project with the same id is', () => {
    const own = mainCanvas('own', [
        ['shop', 'a'],
        ['shop', 'b']
    ]);

    expect(combineTargetsOf({ projectId: 'shop', viewId: 'a' }, [], [own]).mainCanvases).toEqual([]);
    expect(combineTargetsOf({ projectId: 'api', viewId: 'a' }, [], [own]).mainCanvases).toEqual([own]);
});

test('the machine names the canvases of the projects that are not open here', () => {
    const canvas = projectSidebarViews([emptyCanvas('main', 'Plans')], []);
    const listed = (id: string, available: boolean) => ({ summary: { ...projectSummary(id, id, `/work/${id}`), available }, views: canvas });

    expect(canvasesListed([listed('shop', true), listed('docs', true), listed('gone', false), { ...listed('unread', true), views: null }], VIEWS)).toEqual([
        { projectId: 'docs', viewId: 'main', name: 'Plans' }
    ]);
});
