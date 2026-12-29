import { beforeEach, describe, expect, test } from 'bun:test';
import { viewIdsIn } from '@/layout/split';
import { canvasOf as view, projectDocument, terminalNode as node } from '../../testing/project-fixtures';
import { defaultCanvases, liveCanvas } from './canvas';
import { canvasInReach } from './canvas-target';
import { shownViewIds, useDocument } from './document';

const A_CAMERA = { center: { x: 399, y: 298 }, zoom: 1 };
const SIZE = { w: 800, h: 600 };

function state() {
    return useDocument.getState();
}

function views() {
    return [view('a', [node('n1', 40, 40)]), view('b', [node('n2', 900, 900)]), view('c')];
}

beforeEach(() => {
    state().load(projectDocument(views()), { activeViewId: 'a', views: { a: { camera: A_CAMERA, focusedNodeId: null } } });
    defaultCanvases.of('a').getState().setViewport(SIZE);
});

describe('a main canvas over the grid', () => {
    test('has every canvas on it on screen, none focused, and leaves the grid as it was', () => {
        const { layout, edits } = state();
        state().showPlane('main-1', ['a', 'b']);

        expect(shownViewIds(state())).toEqual(['a', 'b']);
        expect(liveCanvas('b')!.order).toEqual(['n2']);
        expect(state()).toMatchObject({ activeViewId: null, bodyFocused: false, layout, edits });
        expect(state().exportLocal()).toMatchObject({ activeViewId: 'a', layout });
    });

    test('focuses one of its canvases, and the one left keeps no selection', () => {
        state().showPlane('main-1', ['a', 'b']);
        state().focusMember('a');
        liveCanvas('a')!.select(['n1']);
        state().focusMember('b');

        expect(state().activeViewId).toBe('b');
        expect(state().lastCanvasViewId).toBe('b');
        expect(defaultCanvases.focused()).toBe('b');
        expect(liveCanvas('a')!.selection).toEqual([]);

        state().focusMember('c');
        expect(state().activeViewId).toBe('b');

        state().focusMember(null);
        expect(state().activeViewId).toBeNull();
        expect(canvasInReach(state())?.id).toBe('b');
    });

    test('keeps the focus while canvases join and leave it', () => {
        state().showPlane('main-1', ['a', 'b']);
        state().focusMember('b');
        state().showPlane('main-1', ['a', 'b', 'c']);
        expect(state().activeViewId).toBe('b');

        state().showPlane('main-1', ['a', 'c']);
        expect(state().activeViewId).toBeNull();
        expect(liveCanvas('b')).toBeNull();
    });

    test('hands a canvas back to its cell with the camera it had there', () => {
        state().showPlane('main-1', ['a', 'b']);
        defaultCanvases.of('a').getState().setCamera({ x: 5000, y: 5000, zoom: 0.2 });
        expect(state().exportLocal().views.a!.camera).toEqual(A_CAMERA);

        state().leavePlane();
        defaultCanvases.of('a').getState().setViewport(SIZE);

        expect(state().plane).toBeNull();
        expect(state().activeViewId).toBe('a');
        expect(liveCanvas('a')!.viewCamera()).toEqual(A_CAMERA);
        expect(liveCanvas('b')).toBeNull();
    });

    test('makes way for the view a person opens, also the one the grid shows already', () => {
        state().showPlane('main-1', ['a', 'b']);
        state().focusMember('a');
        state().setActiveView('a');
        expect(state()).toMatchObject({ plane: null, activeViewId: 'a' });

        state().showPlane('main-1', ['a', 'b']);
        state().showView('c');
        expect(state()).toMatchObject({ plane: null, activeViewId: 'c' });
    });

    test('comes back with the way back of a show, also when only the main canvas made way', () => {
        for (const opened of ['a', 'c']) {
            state().showPlane('main-1', ['a', 'b']);
            state().focusMember('b');
            const { plane, layout } = state();
            const shown = state().showView(opened)!;
            expect(state()).toMatchObject({ plane: null, activeViewId: opened });

            state().undoShowView(shown);
            expect(state()).toMatchObject({ plane, activeViewId: 'b' });
            expect(viewIdsIn(state().layout!)).toEqual(viewIdsIn(layout!));
        }
    });

    test('answers whether a view stands on it, also for the one that has the focus', () => {
        state().showPlane('main-1', ['a', 'b']);

        expect([state().focusMember('b'), state().focusMember('b'), state().focusMember('c')]).toEqual([true, true, false]);
        expect(state()).toMatchObject({ plane: { id: 'main-1' }, activeViewId: 'b' });

        state().leavePlane();
        expect(state().focusMember('b')).toBe(false);
    });

    test('stays while a canvas that also stands in a cell is deleted and brought back', () => {
        state().showPlane('main-1', ['a', 'b']);
        state().trashView('a');
        state().restoreView('a');

        expect(state().plane?.id).toBe('main-1');
        expect(viewIdsIn(state().layout!)).toEqual(['a']);
    });

    test('stays when a view deleted before it was opened comes back', () => {
        state().setActiveView('c');
        state().trashView('c');
        state().setActiveView('a');
        state().showPlane('main-1', ['a', 'b']);
        state().restoreView('c');

        expect(state().plane?.id).toBe('main-1');
        expect(state().views.map((view) => view.id)).toContain('c');
    });

    test('stays while a tab under it goes on under another key', () => {
        state().showLoose('file:old.md');
        state().showPlane('main-1', ['a', 'b']);
        state().replaceViewKey('file:old.md', 'file:new.md');

        expect(state().plane?.id).toBe('main-1');
        expect(viewIdsIn(state().layout!)).toContain('file:new.md');
    });

    test('remembers the locks of a canvas on it, beside the camera of its cell', () => {
        state().showPlane('main-1', ['a', 'b']);
        const { locks } = liveCanvas('a')!;
        defaultCanvases.of('a').setState({ locks: { ...locks, pan: true } });

        expect(state().exportLocal().views.a).toEqual({ camera: A_CAMERA, focusedNodeId: null, locks: { ...locks, pan: true } });
    });

    test('is not moved by the commands of the grid', () => {
        state().showPlane('main-1', ['a', 'b']);
        const { plane } = state();
        state().toggleMaximized();
        state().focusTowards('right');

        expect(state()).toMatchObject({ plane, maximized: null });
    });

    test('loses a canvas a person deletes, and stays up for the others', () => {
        state().showPlane('main-1', ['a', 'b']);
        state().focusMember('a');
        state().trashView('a');

        expect(state().plane).toEqual({ id: 'main-1', members: ['b'], focused: null });
        expect(viewIdsIn(state().layout!)).toEqual(['b']);
    });

    test('loses a canvas another writer deletes, and stays through a reload', () => {
        state().showPlane('main-1', ['a', 'b', 'c']);
        const [a, , c] = views();
        state().applyMerge([a!, c!], {}, [], {});
        expect(state().plane?.members).toEqual(['a', 'c']);

        state().reload(projectDocument([a!]), state().exportLocal() as never);
        expect(state().plane?.members).toEqual(['a']);

        state().load(projectDocument(views()), null);
        expect(state().plane).toBeNull();
    });
});
