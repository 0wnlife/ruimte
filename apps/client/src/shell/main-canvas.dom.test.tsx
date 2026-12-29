import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { MainCanvas, ProjectCanvasView, ProjectNode } from '@ruimte/contracts';
import { act } from 'react';
import { menuItem, openCanvasPage, openContextMenu, type CanvasPage } from '../../testing/canvas-page';
import { clickOn, openSubmenu, until } from '../../testing/dom';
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

test('a press on a canvas gives it the focus and a press between them gives it to the main canvas', async () => {
    await open();
    await combineByMenu('shop', 'Api');
    await until(() => onMainCanvas().length === 2);
    const press = (target: Element): Promise<void> =>
        act(async () => {
            target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
            target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1 }));
        });
    const focused = (): string[] =>
        onMainCanvas().filter((viewId) => canvas.page.host.querySelector(`[data-view-id="${viewId}"][data-split-cell].z-10`) !== null);

    await press(canvas.page.host.querySelector('[data-node-id="api-note"]')!);
    expect(focused()).toEqual(['api']);

    await press(canvas.page.host.querySelector('[data-main-canvas-ground]')!);
    expect(focused()).toEqual([]);
});

/* The page lays nothing out, so every box is given the size of the window's grid. */
async function dropOnMiddle(from: Element, to: Element): Promise<void> {
    const box = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) };
    to.getBoundingClientRect = () => box;
    const dataTransfer = new DataTransfer();
    const fire = (target: Element, type: string): void => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 400, clientY: 300 });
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

test('a canvas dropped on the middle of another one goes on a main canvas with it', async () => {
    await open();

    await dropOnMiddle(row('api'), canvas.page.host.querySelector('[data-split-cell][data-view-id="shop"]')!);
    await until(() => onMainCanvas().length === 2);

    expect(membersKept()).toEqual([['shop', 'api']]);
});
