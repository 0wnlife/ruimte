import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { deviceReferenceOf, type MainCanvas, type ProjectCanvasView, type ProjectNode } from '@ruimte/contracts';
import { act } from 'react';
import { createViewAction } from '@/action-port/person-actions';
import { combineCanvases, joinMainCanvas } from '@/main-canvas/actions';
import { planeOf } from '@/main-canvas/camera';
import { shownMainCanvas } from '@/main-canvas/shown';
import { createOnCanvas } from '@/project/on-canvas';
import { startShowViewWatch } from '@/project/show-view-watch';
import { revealNode } from '@/project/views';
import { defaultCanvases } from '@/state/canvas';
import { useDocument } from '@/state/document';
import { useProject } from '@/state/project';
import { useSettings } from '@/state/settings';
import { writePathsDrag } from '@/surface/canvas/drop';
import { TransportError } from '@/transport-api/transport';
import { menuItem, openCanvasPage, openContextMenu, type CanvasPage } from '../../testing/canvas-page';
import { clickOn, MOD, openSubmenu, pressKey, until } from '../../testing/dom';
import { button, buttonWithText, everything } from '../../testing/dom-helpers';
import { FAKE_SIMULATOR } from '../../testing/fake-devices';
import { FakeMachine } from '../../testing/fake-machine';
import { FAKE_PROJECT } from '../../testing/fake-workspace';
import { keepMainCanvases, type KeptMainCanvases } from '../../testing/main-canvases';

function canvasView(id: string, name: string): ProjectCanvasView {
    const note: ProjectNode = { kind: 'note', id: `${id}-note`, title: name, x: 100, y: 100, w: 300, h: 200, body: name };

    return { kind: 'canvas', id, name, nodes: [note], texts: [], edges: [], layouts: [] };
}

const VIEWS = [canvasView('shop', 'Shop'), canvasView('api', 'Api'), canvasView('docs', 'Docs')];

let machine: FakeMachine;
let kept: KeptMainCanvases;
let canvas: CanvasPage;

async function open(start: MainCanvas[] = []): Promise<void> {
    machine = new FakeMachine();
    kept = keepMainCanvases(machine, start);
    canvas = await openCanvasPage(machine, VIEWS, (host) => host.querySelector('[data-split-cell][data-view-id="shop"]') !== null);
}

function onMainCanvas(): string[] {
    const plane = canvas.page.host.querySelector('[data-main-canvas-ground]')?.parentElement;

    return [...(plane?.querySelectorAll<HTMLElement>('[data-split-cell]') ?? [])].map((member) => member.dataset.viewId ?? '');
}

function row(viewId: string): HTMLElement {
    return canvas.page.host.querySelector<HTMLElement>(`[data-sidebar-row$="view:${viewId}"]`)!;
}

function member(viewId: string): HTMLElement {
    return canvas.page.host.querySelector<HTMLElement>(`[data-split-cell][data-view-id="${viewId}"]`)!;
}

function nodesOn(viewId: string): string[] {
    return [...member(viewId).querySelectorAll<HTMLElement>('[data-node-id]')].map((node) => node.dataset.nodeId ?? '');
}

function membersKept(): string[][] {
    return kept.list().map((mainCanvas) => mainCanvas.members.map((member) => member.viewId));
}

async function combineByMenu(viewId: string, target: string): Promise<void> {
    await openContextMenu(row(viewId));
    await openSubmenu('Combine with');
    await clickOn(menuItem(target));
}

const followed = useSettings.getState().agentsShowViews;

beforeEach(() => {
    localStorage.clear();
});

afterEach(async () => {
    await canvas.close();
    useSettings.setState({ agentsShowViews: followed });
});

test('two canvases combined from the menu stand on one main canvas, which Undo takes apart again', async () => {
    await open();

    await combineByMenu('shop', 'Api');
    await until(() => onMainCanvas().length === 2);

    expect(onMainCanvas()).toEqual(['shop', 'api']);
    expect(membersKept()).toEqual([['shop', 'api']]);
    expect(kept.list()[0]!.members.every((member) => member.projectId === FAKE_PROJECT.projectId)).toBe(true);
    expect(canvas.page.host.querySelector('[data-node-id="api-note"]')).not.toBeNull();

    await clickOn(buttonWithText('Undo'));
    await until(() => onMainCanvas().length === 0);

    expect(kept.list()).toEqual([]);
    expect(canvas.page.host.querySelector('[data-split-cell][data-view-id="shop"]')).not.toBeNull();
});

test('a third canvas joins the main canvas, and it ends once one canvas is left', async () => {
    await open();
    await combineByMenu('shop', 'Api');
    await until(() => onMainCanvas().length === 2);

    await combineByMenu('docs', 'Shop + Api');
    await until(() => onMainCanvas().length === 3);
    expect(membersKept()).toEqual([['shop', 'api', 'docs']]);

    for (const viewId of ['shop', 'api']) {
        await openContextMenu(row(viewId));
        await clickOn(menuItem('Remove from main canvas'));
        await until(() => !onMainCanvas().includes(viewId));
    }

    await until(() => onMainCanvas().length === 0);
    expect(kept.list()).toEqual([]);
});

async function press(target: Element): Promise<void> {
    await act(async () => {
        target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
        target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1 }));
    });
}

function focusedMember(): string | null {
    return canvas.page.host.querySelector<HTMLElement>('[data-split-cell].z-10')?.dataset.viewId ?? null;
}

function nodeOf(viewId: string): HTMLElement {
    return canvas.page.host.querySelector<HTMLElement>(`[data-node-id="${viewId}-note"]`)!;
}

function ground(): HTMLElement {
    return canvas.page.host.querySelector<HTMLElement>('[data-main-canvas-ground]')!;
}

test('the dock adds a node to the canvas with the focus, which stands in no cell of the grid', async () => {
    await open();
    await combineByMenu('shop', 'Api');
    await until(() => onMainCanvas().length === 2);
    await press(nodeOf('api'));

    await clickOn(button('Add'));
    await clickOn(menuItem('Note'));
    await until(() => nodesOn('api').length === 2);

    expect(nodesOn('shop')).toEqual(['shop-note']);
    expect(onMainCanvas()).toEqual(['shop', 'api']);
});

/* The drag of files from the panel, over the canvas under the pointer and onto it. */
async function dropFile(viewId: string, path: string): Promise<void> {
    const surface = member(viewId).querySelector('[data-canvas-surface]')!;
    const dataTransfer = new DataTransfer();
    writePathsDrag(dataTransfer, [path]);

    await act(async () => {
        for (const type of ['dragover', 'drop']) {
            const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 200, clientY: 200 });
            Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
            surface.dispatchEvent(event);
        }
    });
}

test('a file lands on the canvas it is dropped on, though another one has the focus', async () => {
    await open();
    await combineByMenu('shop', 'Api');
    await until(() => onMainCanvas().length === 2);
    await press(nodeOf('shop'));

    await dropFile('api', '/work/atlas/readme.md');
    await until(() => nodesOn('api').length === 2);

    expect(nodesOn('shop')).toEqual(['shop-note']);
    expect(onMainCanvas()).toEqual(['shop', 'api']);
    expect(focusedMember()).toBe('api');
});

test('going to a node on a canvas of the main canvas leaves the main canvas up', async () => {
    await open();
    await combineByMenu('shop', 'Api');
    await until(() => onMainCanvas().length === 2);

    await act(async () => revealNode('api-note'));

    expect(onMainCanvas()).toEqual(['shop', 'api']);
    expect(focusedMember()).toBe('api');
});

test('a view an agent shows takes the place of the main canvas, and Back leads there again', async () => {
    useSettings.setState({ agentsShowViews: true });
    await open();
    const stopWatch = startShowViewWatch();
    await combineByMenu('shop', 'Api');
    await until(() => onMainCanvas().length === 2);

    await act(async () => machine.emit('project.showView', { projectId: FAKE_PROJECT.projectId, viewId: 'shop', by: 'term-1' }));
    await until(() => onMainCanvas().length === 0);

    await clickOn(buttonWithText('Back'));
    stopWatch();

    expect(onMainCanvas()).toEqual(['shop', 'api']);
});

test('a press on a canvas gives it the focus and a press between them gives it to the main canvas', async () => {
    await open();
    await combineByMenu('shop', 'Api');
    await until(() => onMainCanvas().length === 2);

    await press(nodeOf('api'));
    expect(focusedMember()).toBe('api');

    await press(ground());
    expect(focusedMember()).toBeNull();
});

test('Escape steps out of a canvas once nothing on it is selected', async () => {
    await open();
    await combineByMenu('shop', 'Api');
    await until(() => onMainCanvas().length === 2);
    await press(nodeOf('api'));

    for (let i = 0; i < 4 && focusedMember() !== null; i++) {
        await pressKey(document.body, 'Escape');
    }

    expect(focusedMember()).toBeNull();
    expect(onMainCanvas()).toEqual(['shop', 'api']);
});

test('the keys of a main canvas act on it and never on a canvas behind it', async () => {
    await open();
    await combineByMenu('api', 'Docs');
    await until(() => onMainCanvas().length === 2);
    const zoom = (): string => canvas.page.host.textContent?.match(/\d+%/)?.[0] ?? '';
    const before = zoom();

    await pressKey(document.body, '-');
    expect(zoom()).not.toBe(before);

    await pressKey(document.body, 'a', MOD);
    await pressKey(document.body, 'Backspace');
    await pressKey(document.body, 'z', MOD);
    await until(() => onMainCanvas().length === 0);

    expect(kept.list()).toEqual([]);
    expect(nodeOf('shop')).not.toBeNull();
});

test('the close key goes back to the grid and leaves the main canvas as it is', async () => {
    await open();
    await combineByMenu('api', 'Docs');
    await until(() => onMainCanvas().length === 2);

    await pressKey(document.body, 'w', MOD);
    await until(() => onMainCanvas().length === 0);

    expect(membersKept()).toEqual([['api', 'docs']]);
    expect(canvas.page.host.querySelector('[data-split-cell][data-view-id="shop"]')).not.toBeNull();
});

/* The page lays nothing out, so every box is given the size of the window's grid. */
async function dropAt(from: Element, to: Element, spot: { x: number; y: number }): Promise<void> {
    const box = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) };
    to.getBoundingClientRect = () => box;
    const dataTransfer = new DataTransfer();
    const fire = (target: Element, type: string): void => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: spot.x, clientY: spot.y });
        Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
        target.dispatchEvent(event);
    };

    await act(async () => {
        fire(from, 'dragstart');
        fire(to, 'dragover');
        fire(to, 'drop');
        fire(from, 'dragend');
    });
}

function dropOnMiddle(from: Element, to: Element): Promise<void> {
    return dropAt(from, to, { x: 400, y: 300 });
}

function mainCanvasRow(): HTMLElement | null {
    return canvas.page.host.querySelector<HTMLElement>('[data-sidebar-row^="main-canvas:"]');
}

function orders(): MainCanvas {
    const members = ['shop', 'api'].map((viewId, index) => ({ projectId: FAKE_PROJECT.projectId, viewId, x: index * 1000, y: 0 }));

    return { id: 'both', rev: 1, name: 'Orders', members };
}

test('the sidebar lists a main canvas, opens it and takes a canvas dropped on its row', async () => {
    await open([orders()]);
    await until(() => mainCanvasRow() !== null);
    expect(mainCanvasRow()!.textContent).toContain('Orders');

    await clickOn(mainCanvasRow());
    await until(() => onMainCanvas().length === 2);

    await dropOnMiddle(row('docs'), mainCanvasRow()!);
    await until(() => onMainCanvas().length === 3);
    expect(membersKept()).toEqual([['shop', 'api', 'docs']]);
});

test('a canvas picked in the sidebar opens by itself, and the main canvas keeps it', async () => {
    await open([orders()]);
    await until(() => mainCanvasRow() !== null);
    await clickOn(mainCanvasRow());
    await until(() => onMainCanvas().length === 2);

    await clickOn(row('api'));
    await until(() => onMainCanvas().length === 0);

    expect(canvas.page.host.querySelector('[data-split-cell][data-view-id="api"]')).not.toBeNull();
    expect(membersKept()).toEqual([['shop', 'api']]);
});

test('a canvas dropped on the edge of another one stands beside it, on no main canvas', async () => {
    await open();

    await dropAt(row('api'), canvas.page.host.querySelector('[data-split-cell][data-view-id="shop"]')!, { x: 790, y: 300 });
    await until(() => canvas.page.host.querySelectorAll('[data-split-cell]').length === 2);

    expect(kept.list()).toEqual([]);
});

test('a canvas dropped on the middle of another one goes on a main canvas with it', async () => {
    await open();

    await dropOnMiddle(row('api'), canvas.page.host.querySelector('[data-split-cell][data-view-id="shop"]')!);
    await until(() => onMainCanvas().length === 2);

    expect(membersKept()).toEqual([['shop', 'api']]);
});

async function openBoth(start: MainCanvas[] = [orders()]): Promise<void> {
    await open(start);
    await until(() => mainCanvasRow() !== null);
    await clickOn(mainCanvasRow());
    await until(() => onMainCanvas().length === start[0]!.members.length);
}

/* The way a person moves a canvas: its title dragged from one point to another. */
async function dragFrame(viewId: string, to: { x: number; y: number }): Promise<void> {
    const title = member(viewId).querySelector('[data-canvas-frame] [aria-label^="Move the canvas"]')!;

    await act(async () => {
        for (const [type, at] of [
            ['pointerdown', { x: 0, y: 0 }],
            ['pointermove', to],
            ['pointerup', to]
        ] as const) {
            title.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: at.x, clientY: at.y }));
        }
    });
}

test('a canvas someone else takes off leaves the main canvas on screen, and the grid comes back once it ends', async () => {
    const { members } = orders();
    await openBoth([{ ...orders(), members: [...members, { ...members[0]!, viewId: 'docs', x: 2000 }] }]);

    await act(async () => kept.changeElsewhere(([all]) => [{ ...all!, rev: 2, members }]));
    expect(onMainCanvas()).toEqual(['shop', 'api']);

    await act(async () => kept.changeElsewhere(() => []));
    expect(onMainCanvas()).toEqual([]);
    expect(member('shop')).not.toBeNull();
});

test('a move the machine refuses puts the canvas back and says so', async () => {
    await openBoth();
    const before = member('api').querySelector('[data-canvas-frame]')!;
    // Another window saved in between, and the event about it is still on its way.
    machine.answer('canvas.saveMainCanvases', () => {
        throw new TransportError('rev-conflict', 'The main canvas both is at revision 2');
    });

    await dragFrame('api', { x: 400, y: 0 });
    await until(() => everything().includes('Could not change the main canvas'));

    expect(planeOf('both').getState().held).toEqual({});
    expect(before.isConnected).toBe(true);
    expect(kept.list()[0]!.members[1]).toMatchObject({ viewId: 'api', x: 1000 });
});

test('Undo of a main canvas whose canvas is gone says why, and changes nothing', async () => {
    await openBoth();
    await openContextMenu(mainCanvasRow()!);
    await clickOn(menuItem('Take apart'));
    await until(() => onMainCanvas().length === 0);
    kept.dropCanvas('api');

    await clickOn(buttonWithText('Undo'));
    await until(() => everything().includes('Could not undo this step'));

    expect(kept.list()).toEqual([]);
    expect(onMainCanvas()).toEqual([]);
});

test('Undo of a main canvas that was not on screen leaves the grid where it is', async () => {
    const members = ['one', 'two'].map((viewId, index) => ({ projectId: 'project-other', viewId, x: index * 1000, y: 0 }));
    await open([{ id: 'other', rev: 1, name: 'Elsewhere', members }]);
    await until(() => mainCanvasRow() !== null);
    await openContextMenu(mainCanvasRow()!);
    await clickOn(menuItem('Take apart'));
    await until(() => mainCanvasRow() === null);

    await clickOn(buttonWithText('Undo'));
    await until(() => mainCanvasRow() !== null);

    expect(canvas.page.host.querySelector('[data-main-canvas-ground]')).toBeNull();
});

test('a canvas is not offered a main canvas of another project', async () => {
    const members = ['one', 'two'].map((viewId, index) => ({ projectId: 'project-other', viewId, x: index * 1000, y: 0 }));
    await open([{ id: 'other', rev: 1, name: 'Elsewhere', members }]);
    await until(() => mainCanvasRow() !== null);

    await dropOnMiddle(row('docs'), mainCanvasRow()!);
    await openContextMenu(row('shop'));
    await openSubmenu('Combine with');

    expect(menuItem('Elsewhere')).toBeNull();
    expect(membersKept()).toEqual([['one', 'two']]);
});

test('a lock of the canvas with the focus holds for the wheel over the main canvas', async () => {
    await openBoth();
    await press(nodeOf('api'));
    await clickOn(button('Lock'));
    await clickOn(document.querySelector('[role="menuitemcheckbox"]'));
    const locks = defaultCanvases.peek('api')!.getState().locks;
    const at = planeOf('both').getState().camera;

    const wheel = async (): Promise<void> => {
        await act(async () => {
            ground().dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 0, deltaY: 40 }));
        });
    };

    expect(locks.pan).toBe(true);
    await wheel();
    await press(ground());
    await wheel();
    await until(() => planeOf('both').getState().camera.y !== at.y);

    expect(planeOf('both').getState().camera.y).toBe(at.y - 40);
});

test('a project opens on the main canvas it had on screen', async () => {
    shownMainCanvas('fake-machine', FAKE_PROJECT.projectId).write({ id: 'both', camera: null });

    machine = new FakeMachine();
    kept = keepMainCanvases(machine, [orders()]);
    canvas = await openCanvasPage(machine, VIEWS, (host) => host.querySelector('[data-main-canvas-ground]') !== null);

    expect(onMainCanvas()).toEqual(['shop', 'api']);
});

test('two canvases combined with one before the machine answered stand on one main canvas with it', async () => {
    await open();

    await act(async () => {
        await Promise.all([combineCanvases('shop', 'api'), combineCanvases('shop', 'docs')]);
    });

    expect(membersKept()).toEqual([['shop', 'api', 'docs']]);
    expect(new Set(kept.list()[0]!.members.map(({ x, y }) => `${x},${y}`)).size).toBe(3);
});

test('a canvas keeps clear of the ones on the main canvas when another project is on screen by its turn', async () => {
    const wide = canvasView('api', 'Api');
    machine = new FakeMachine();
    kept = keepMainCanvases(machine, [orders()]);
    canvas = await openCanvasPage(
        machine,
        [VIEWS[0]!, { ...wide, nodes: [{ ...wide.nodes[0]!, w: 3000 }] }, VIEWS[2]!],
        (host) => host.querySelector('[data-sidebar-row^="main-canvas:"]') !== null
    );

    await act(async () => {
        const joined = joinMainCanvas('both', 'docs');
        useProject.setState({ current: { ...useProject.getState().current!, projectId: 'project-next' } });
        await joined;
    });

    const [, api, docs] = kept.list()[0]!.members;
    expect(docs!.x).toBeGreaterThan(api!.x + 3000);
});

test('the undo key leaves the steps of a main canvas that is not on screen alone', async () => {
    const pair = (id: string, viewIds: string[]): MainCanvas => ({
        id,
        rev: 1,
        name: id,
        members: viewIds.map((viewId, index) => ({ projectId: FAKE_PROJECT.projectId, viewId, x: index * 1000, y: 0 }))
    });
    machine = new FakeMachine();
    kept = keepMainCanvases(machine, [pair('first', ['shop', 'api']), pair('second', ['docs', 'notes'])]);
    canvas = await openCanvasPage(
        machine,
        [...VIEWS, canvasView('notes', 'Notes')],
        (host) => host.querySelector('[data-sidebar-row^="main-canvas:"]') !== null
    );
    const rowOf = (id: string): HTMLElement => canvas.page.host.querySelector<HTMLElement>(`[data-sidebar-row="main-canvas:${id}"]`)!;
    await clickOn(rowOf('first'));
    await until(() => onMainCanvas().includes('api'));
    await dragFrame('api', { x: 400, y: 0 });
    await until(() => kept.list().some(({ rev }) => rev === 2));
    const moved = kept.list();

    await clickOn(rowOf('second'));
    await until(() => onMainCanvas().includes('docs'));
    await press(ground());
    await pressKey(document.body, 'z', MOD);
    expect(kept.list()).toEqual(moved);

    await clickOn(rowOf('first'));
    await until(() => onMainCanvas().includes('api'));
    await press(ground());
    await pressKey(document.body, 'z', MOD);
    await until(() => kept.list() !== moved);
    expect(kept.list().find(({ id }) => id === 'first')!.members[1]!.x).toBe(1000);
});

test('the dock of the main canvas stands over the pages on it', async () => {
    await openBoth();

    expect(button('Fit everything')!.closest('[data-canvas-overlay]')).not.toBeNull();
});

describe('a view made for the canvas in reach', () => {
    /* `meanwhile` runs between making the view and placing it. */
    async function place(meanwhile: () => void = () => undefined): Promise<void> {
        await act(async () => {
            await createOnCanvas(async () => {
                const id = await createViewAction('device', { device: deviceReferenceOf(FAKE_SIMULATOR) });
                meanwhile();

                return id;
            });
        });
    }

    test('goes where the person looks on the main canvas, which comes back', async () => {
        await openBoth();
        await press(nodeOf('api'));
        await act(async () => planeOf('both').getState().panBy(-4000, -3000));
        const { center } = defaultCanvases.peek('api')!.getState().viewCamera()!;

        await place();

        const node = useDocument
            .getState()
            .exportViews()
            .flatMap((view) => (view.kind === 'canvas' && view.id === 'api' ? view.nodes : []))
            .find((candidate) => candidate.kind === 'device')!;
        expect(onMainCanvas()).toEqual(['shop', 'api']);
        expect(focusedMember()).toBe('api');
        expect(Math.abs(node.x + node.w / 2 - center.x)).toBeLessThan(40);
        expect(Math.abs(node.y + node.h / 2 - center.y)).toBeLessThan(40);
    });

    test('leaves the main canvas away when another project was opened meanwhile', async () => {
        await openBoth();
        await press(nodeOf('api'));

        await place(() => useProject.setState({ current: { ...useProject.getState().current!, projectId: 'project-next' } }));

        expect(useDocument.getState().plane).toBeNull();
        expect(useDocument.getState().views.some((view) => view.kind === 'device')).toBe(true);
    });

    test('leaves the main canvas away when the person opened something else meanwhile', async () => {
        await openBoth();
        await press(nodeOf('api'));

        await place(() => useDocument.getState().setActiveView('docs'));

        expect(onMainCanvas()).toEqual([]);
    });
});
