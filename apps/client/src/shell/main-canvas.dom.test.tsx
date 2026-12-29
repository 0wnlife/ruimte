import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { MainCanvas, ProjectCanvasView, ProjectNode } from '@ruimte/contracts';
import { act } from 'react';
import { shownMainCanvas } from '@/main-canvas/shown';
import { menuItem, openCanvasPage, openContextMenu, type CanvasPage } from '../../testing/canvas-page';
import { clickOn, MOD, openSubmenu, pressKey, until } from '../../testing/dom';
import { buttonWithText } from '../../testing/dom-helpers';
import { FakeMachine } from '../../testing/fake-machine';
import { FAKE_PROJECT } from '../../testing/fake-workspace';
import { keepMainCanvases } from '../../testing/main-canvases';

function canvasView(id: string, name: string): ProjectCanvasView {
    const note: ProjectNode = { kind: 'note', id: `${id}-note`, title: name, x: 100, y: 100, w: 300, h: 200, body: name };

    return { kind: 'canvas', id, name, nodes: [note], texts: [], edges: [], layouts: [] };
}

const VIEWS = [canvasView('shop', 'Shop'), canvasView('api', 'Api'), canvasView('docs', 'Docs')];

let machine: FakeMachine;
let kept: { list(): readonly MainCanvas[] };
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

function membersKept(): string[][] {
    return kept.list().map((mainCanvas) => mainCanvas.members.map((member) => member.viewId));
}

async function combineByMenu(viewId: string, target: string): Promise<void> {
    await openContextMenu(row(viewId));
    await openSubmenu('Combine with');
    await clickOn(menuItem(target));
}

beforeEach(() => {
    localStorage.clear();
});

afterEach(async () => {
    await canvas.close();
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

test('a project opens on the main canvas it had on screen', async () => {
    shownMainCanvas('fake-machine', FAKE_PROJECT.projectId).write({ id: 'both', camera: null });

    machine = new FakeMachine();
    kept = keepMainCanvases(machine, [orders()]);
    canvas = await openCanvasPage(machine, VIEWS, (host) => host.querySelector('[data-main-canvas-ground]') !== null);

    expect(onMainCanvas()).toEqual(['shop', 'api']);
});
