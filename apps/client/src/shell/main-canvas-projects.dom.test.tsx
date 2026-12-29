import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
    deviceReferenceOf,
    projectSidebarViews,
    type DiagramDocument,
    type MainCanvas,
    type ProjectCanvasView,
    type ProjectNode,
    type ProjectSummary
} from '@ruimte/contracts';
import { act } from 'react';
import { perform } from '@/action-port/perform';
import { createViewAction } from '@/action-port/person-actions';
import { foldList } from '@/clients/project/list';
import type { DesktopBridge } from '@/desktop/bridge';
import { followStart, startLaunch } from '@/launches/actions';
import { useLaunches } from '@/launches/state';
import { shownMainCanvas } from '@/main-canvas/shown';
import { openInWindow } from '@/main-canvas/takeover';
import { createOnCanvas } from '@/project/on-canvas';
import { showViewWhenItLands } from '@/project/views';
import { defaultDocumentStore } from '@/state/document';
import { useFiles } from '@/state/files';
import { nodesInSight } from '@/state/in-sight';
import { placeInFront, placeOf } from '@/state/places';
import { defaultProjectStore, useProject } from '@/state/project';
import { useSettings } from '@/state/settings';
import { useToasts } from '@/state/toasts';
import { defaultWorkspaceStores } from '@/state/workspace';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { writePathsDrag } from '@/surface/canvas/drop';
import { clientsOf, projectClient } from '@/workspace/connections';
import { menuItem, openCanvasPage, openContextMenu, type CanvasPage } from '../../testing/canvas-page';
import { clickOn, openSubmenu, until } from '../../testing/dom';
import { button, buttonWithText } from '../../testing/dom-helpers';
import { FAKE_SIMULATOR } from '../../testing/fake-devices';
import { FakeMachine } from '../../testing/fake-machine';
import { FAKE_PROJECT } from '../../testing/fake-workspace';
import { keepMainCanvases, type KeptMainCanvases } from '../../testing/main-canvases';
import { projectSummary } from '../../testing/project-fixtures';

const MACHINE = 'fake-machine';
const API = projectSummary('project-api', 'Api', '/work/api');

/* Both projects have a canvas `main`, as every project starts with one. */
function canvasView(name: string, noteId: string): ProjectCanvasView {
    const note: ProjectNode = { kind: 'note', id: noteId, title: name, x: 100, y: 100, w: 300, h: 200, body: name };

    return { kind: 'canvas', id: 'main', name, nodes: [note], texts: [], edges: [], layouts: [] };
}

const SHOP_VIEW = canvasView('Shop', 'shop-note');
const API_VIEW = canvasView('Orders', 'api-note');
const FLOW_NODE: ProjectNode = { id: 'flow', kind: 'diagram', title: 'Flow', viewId: 'diagram-flow', x: 100, y: 400, w: 400, h: 300 };
const FLOW_VIEW = { kind: 'diagram', id: 'diagram-flow', name: 'Flow' } as unknown as ProjectCanvasView;
const BOTH: MainCanvas = {
    id: 'both',
    rev: 1,
    name: 'Launch',
    members: [
        { projectId: FAKE_PROJECT.projectId, viewId: 'main', x: 0, y: 0 },
        { projectId: API.projectId, viewId: 'main', x: 1000, y: 0 }
    ]
};

let machine: FakeMachine;
let kept: KeptMainCanvases;
let canvas: CanvasPage;
let apiViews: ProjectCanvasView[];
let shopViews: ProjectCanvasView[];

async function open(start: MainCanvas[], api: ProjectSummary = API): Promise<void> {
    machine = new FakeMachine();
    kept = keepMainCanvases(machine, start);
    machine.answer('project.sidebar', () => ({
        projects: [
            { summary: FAKE_PROJECT, views: projectSidebarViews([SHOP_VIEW], []) },
            { summary: api, views: projectSidebarViews(apiViews, []) }
        ]
    }));
    canvas = await openCanvasPage(machine, shopViews, 'shop-note');
    machine.answer('project.open', ({ projectId }) => {
        const ofApi = projectId === API.projectId;
        const summary = ofApi ? API : FAKE_PROJECT;

        return {
            summary,
            document: { version: 3, rev: 1, name: summary.name, color: summary.color, views: ofApi ? apiViews : shopViews },
            local: { activeViewId: 'main', views: {} }
        } as never;
    });
    machine.answer('project.list', () => ({ projects: [FAKE_PROJECT, api] }));
    await act(async () => foldList(MACHINE, [FAKE_PROJECT, api]));
}

async function showMainCanvas(): Promise<void> {
    await until(() => row('main-canvas:both') !== null);
    await clickOn(row('main-canvas:both'));
}

function row(id: string): HTMLElement | null {
    return canvas.page.host.querySelector<HTMLElement>(`[data-sidebar-row$="${id}"]`);
}

function node(id: string): HTMLElement | null {
    return canvas.page.host.querySelector<HTMLElement>(`[data-node-id="${id}"]`);
}

function cellOf(noteId: string): HTMLElement {
    return node(noteId)!.closest<HTMLElement>('[data-split-cell]')!;
}

function nodesBeside(noteId: string): string[] {
    return [...cellOf(noteId).querySelectorAll<HTMLElement>('[data-node-id]')].map((each) => each.dataset.nodeId ?? '');
}

async function press(target: Element): Promise<void> {
    await act(async () => {
        target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
        target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1 }));
    });
}

function documentOf(views: ProjectCanvasView[]) {
    return { version: 3, rev: 1, name: API.name, color: API.color, views };
}

function shownProject(): string | null {
    return useProject.getState().current?.projectId ?? null;
}

function membersKept(): string[][] {
    return kept.list().map(({ members }) => members.map(({ projectId, viewId }) => `${projectId}/${viewId}`));
}

const scope = useSettings.getState().sidebarScope;

beforeEach(() => {
    localStorage.clear();
    apiViews = [API_VIEW];
    shopViews = [SHOP_VIEW];
});

afterEach(async () => {
    await canvas.close();
    useSettings.setState({ sidebarScope: scope });
});

test('canvases of two projects stand on one main canvas, and a node goes to the project of the canvas in use', async () => {
    await open([BOTH]);
    await showMainCanvas();
    await until(() => node('api-note') !== null);

    expect(node('shop-note')).not.toBeNull();
    expect(cellOf('shop-note')).not.toBe(cellOf('api-note'));
    expect(shownProject()).toBe(FAKE_PROJECT.projectId);

    await press(node('api-note')!);
    expect(cellOf('api-note').classList.contains('z-10')).toBe(true);
    expect(shownProject()).toBe(API.projectId);

    await clickOn(button('Add'));
    await clickOn(menuItem('Note'));
    await until(() => nodesBeside('api-note').length === 2);
    expect(nodesBeside('shop-note')).toEqual(['shop-note']);

    await projectClient.flush();
    expect(machine.requests('project.save').map(({ projectId }) => projectId)).toEqual([API.projectId]);

    await press(node('shop-note')!);
    expect(cellOf('api-note').classList.contains('z-10')).toBe(false);
    expect(cellOf('shop-note').classList.contains('z-10')).toBe(true);
    expect(shownProject()).toBe(FAKE_PROJECT.projectId);
});

test('a file dropped on a canvas goes in the project of that canvas, though another one is in use', async () => {
    await open([BOTH]);
    await showMainCanvas();
    await until(() => node('api-note') !== null);
    await press(node('shop-note')!);

    const dataTransfer = new DataTransfer();
    writePathsDrag(dataTransfer, ['/work/api/readme.md']);
    await act(async () => {
        const event = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 });
        Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
        cellOf('api-note').querySelector('[data-canvas-surface]')!.dispatchEvent(event);
    });
    await until(() => nodesBeside('api-note').length === 2);

    expect(nodesBeside('shop-note')).toEqual(['shop-note']);
});

test('the canvas of a closed project waits as a card until the person opens the project', async () => {
    await open([BOTH], { ...API, closedAt: 5 });
    await showMainCanvas();
    await until(() => buttonWithText('Open project') !== null);

    expect(node('api-note')).toBeNull();
    expect(node('shop-note')).not.toBeNull();

    await clickOn(buttonWithText('Open project'));
    await until(() => node('api-note') !== null);
});

test('a project that closes leaves its card on the main canvas, which stays', async () => {
    await open([BOTH]);
    await showMainCanvas();
    await until(() => node('api-note') !== null);
    await press(node('api-note')!);

    await act(async () => {
        await perform('project.close', { endpointId: MACHINE, projectId: API.projectId });
    });
    await until(() => buttonWithText('Open project') !== null);

    expect(machine.requests('project.close')).toEqual([{ projectId: API.projectId }]);
    expect(node('shop-note')).not.toBeNull();
    expect(shownProject()).toBe(FAKE_PROJECT.projectId);
});

test('a project that is gone says so, and its canvas can be removed', async () => {
    await open([BOTH], { ...API, available: false });
    await showMainCanvas();
    await until(() => buttonWithText('Remove from main canvas') !== null);
    await clickOn(buttonWithText('Remove from main canvas'));
    await until(() => kept.list().length === 0);

    expect(node('shop-note')).not.toBeNull();
});

test('a project that does not open says why', async () => {
    await open([BOTH]);
    machine.answer('project.open', () => {
        throw new Error('The environment is not ready');
    });
    await showMainCanvas();
    await until(() => buttonWithText('Try again') !== null);

    expect(canvas.page.host.textContent).toContain('The environment is not ready');
});

test('a new view in another project opens that project in the window, on the view', async () => {
    await open([BOTH]);
    await showMainCanvas();
    await until(() => node('api-note') !== null);
    await press(node('api-note')!);

    machine.answer('project.save', ({ projectId, content, baseRev }) => {
        if (projectId === API.projectId) {
            apiViews = content.views as ProjectCanvasView[];
        }

        return { rev: baseRev + 1 } as never;
    });
    await act(async () => {
        await createViewAction('drawing', {}, placeInFront());
    });
    await until(() => canvas.page.host.querySelector('[data-main-canvas-ground]') === null);

    expect(shownProject()).toBe(API.projectId);
    expect(apiViews.map(({ kind }) => kind as string)).toEqual(['canvas', 'drawing']);
    await until(() => canvas.page.host.querySelector(`[data-split-cell][data-view-id="${apiViews[1]!.id}"]`) !== null);
});

test('the menu of a canvas offers those of other projects, and combining shows both', async () => {
    await open([]);
    await openContextMenu(row('view:main')!);
    await openSubmenu('Combine with');
    await until(() => menuItem('Orders') !== null);
    await clickOn(menuItem('Orders'));
    await until(() => node('api-note') !== null);

    expect(node('shop-note')).not.toBeNull();
    expect(membersKept()).toEqual([[`${FAKE_PROJECT.projectId}/main`, `${API.projectId}/main`]]);
    // Its project opened before it got a place, so it stands clear of what the other one holds.
    expect(kept.list()[0]!.members[1]!.x).toBeGreaterThan(300);
});

test('a canvas of another project dragged from the sidebar combines with the one it is dropped on', async () => {
    useSettings.setState({ sidebarScope: 'all-open' });
    await open([]);
    const canvasRow = (): HTMLElement | undefined =>
        [...canvas.page.host.querySelectorAll<HTMLElement>('[data-sidebar-row][draggable="true"]')].find((each) => each.textContent?.includes('Orders'));
    await until(() => canvasRow() !== undefined);

    const target = cellOf('shop-note');
    target.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) });
    const dataTransfer = new DataTransfer();
    const source = canvasRow()!;
    await act(async () => {
        for (const [on, type] of [
            [source, 'dragstart'],
            [target, 'dragover'],
            [target, 'drop'],
            [source, 'dragend']
        ] as const) {
            const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 400, clientY: 300 });
            Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
            on.dispatchEvent(event);
        }
    });
    await until(() => node('api-note') !== null);

    expect(membersKept()).toEqual([[`${FAKE_PROJECT.projectId}/main`, `${API.projectId}/main`]]);
});

test('a launch runs in the project of the canvas in use, and a question about one brings its project in front', async () => {
    await open([BOTH]);
    machine.answer('launch.start', () => ({ outcome: 'started' }) as never);
    await showMainCanvas();
    await until(() => node('api-note') !== null);
    await press(node('api-note')!);
    await act(async () => void (await startLaunch('dev')));
    expect(machine.requests('launch.start').map(({ projectId }) => projectId)).toEqual([API.projectId]);

    await press(node('shop-note')!);
    expect(shownProject()).toBe(FAKE_PROJECT.projectId);

    const owner = { endpointId: MACHINE, projectId: API.projectId };
    const busy = { port: 3000, projectId: API.projectId, launchId: 'web' };
    await act(async () => followStart(owner, 'dev', { restart: false, replace: false, approve: false, cards: true }, { outcome: 'busy', busy } as never));
    expect(shownProject()).toBe(API.projectId);
    expect(useLaunches.getState().ask).toMatchObject({ kind: 'busy', owner });
});

test('the nodes of every project on the main canvas are in sight', async () => {
    await open([BOTH]);
    await showMainCanvas();
    await until(() => node('api-note') !== null);

    expect(nodesInSight().flat().sort()).toEqual(['api-note', 'shop-note']);
});

test('a device made for a canvas of another project goes on it, and the main canvas stays', async () => {
    await open([BOTH]);
    await showMainCanvas();
    await until(() => node('api-note') !== null);
    await press(node('api-note')!);
    await act(async () => void (await createOnCanvas((place) => createViewAction('device', { device: deviceReferenceOf(FAKE_SIMULATOR) }, place))));
    await until(() => nodesBeside('api-note').length === 2);

    expect(node('shop-note')).not.toBeNull();
    expect(machine.requests('project.open').filter(({ projectId }) => projectId === API.projectId)).toHaveLength(1);
});

async function showBoth(): Promise<WorkspaceStores> {
    await open([BOTH]);
    await showMainCanvas();
    await until(() => node('api-note') !== null);

    return placeOf(API.projectId)!;
}

test('a press between the canvases brings the project of the window to the front', async () => {
    await showBoth();
    await press(node('api-note')!);
    expect(shownProject()).toBe(API.projectId);

    await press(canvas.page.host.querySelector('[data-main-canvas-ground]')!);
    expect(shownProject()).toBe(FAKE_PROJECT.projectId);
});

test('a project that was not saved says so by its name, and its button saves that project', async () => {
    const guest = await showBoth();
    machine.answer('project.save', () => {
        throw new Error('The disk is full');
    });
    await act(async () => {
        guest.document.getState().renameView('main', 'Invoices');
        await clientsOf(guest)
            .projects.flush()
            .catch(() => undefined);
    });
    const banners = (): string[] => [...document.querySelectorAll('[role="status"], [role="alert"]')].map((each) => each.textContent ?? '');
    await until(() => banners().some((text) => text.includes('Api: ')));
    expect(shownProject()).toBe(FAKE_PROJECT.projectId);

    machine.answer('project.save', ({ baseRev }) => ({ rev: baseRev + 1 }) as never);
    const asked = machine.requests('project.save').length;
    await clickOn(buttonWithText('Try again'));
    await until(() => machine.requests('project.save').length > asked);

    expect(machine.requests('project.save').at(-1)?.projectId).toBe(API.projectId);
    await until(() => !banners().some((text) => text.includes('Api: ')));
});

test('a file opened from a canvas of another project opens in that project, and leaves the files of this one alone', async () => {
    const guest = await showBoth();
    // The canvas of the window's own project has the focus, so the file and not the front says where it goes.
    await press(node('shop-note')!);

    await act(async () => useFiles.getState().open(guest, '/work/api/orders.ts', 10));
    await until(() => defaultProjectStore.getState().current?.projectId === API.projectId && useFiles.getState().tabs.length > 0);
    expect(useFiles.getState().tabs.map(({ key }) => key)).toEqual(['/work/api/orders.ts']);

    await act(async () => void (await perform('project.switch', { endpointId: MACHINE, projectId: FAKE_PROJECT.projectId })));
    await until(() => defaultProjectStore.getState().current?.projectId === FAKE_PROJECT.projectId);
    expect(useFiles.getState().tabs).toEqual([]);
});

test('a file of this project opens here, though a canvas of another one is in front', async () => {
    await showBoth();
    await press(node('api-note')!);

    await act(async () => useFiles.getState().open(defaultWorkspaceStores, '/work/shop/cart.ts', 10));

    expect(useFiles.getState().tabs.map(({ key }) => key)).toEqual(['/work/shop/cart.ts']);
    expect(shownProject()).toBe(FAKE_PROJECT.projectId);
    expect(defaultDocumentStore.getState().plane).toBeNull();
});

test('a file of a project another window has says so, since nothing can open it from here', async () => {
    const guest = await showBoth();
    const before = window.ruimteDesktop;
    window.ruimteDesktop = { claimWindow: async () => false, openWindow: () => undefined } as unknown as DesktopBridge;

    try {
        await act(async () => useFiles.getState().open(guest, '/work/api/orders.ts', 10));
        await until(() => useToasts.getState().toasts.some(({ title }) => title === '“Api” is open in another window. Open this there.'));
    } finally {
        window.ruimteDesktop = before;
    }

    expect(useFiles.getState().tabs).toEqual([]);
    expect(shownProject()).toBe(FAKE_PROJECT.projectId);
});

test('two diagrams with the same id each show what their own project has', async () => {
    shopViews = [{ ...SHOP_VIEW, nodes: [...SHOP_VIEW.nodes, { ...FLOW_NODE, id: 'shop-flow' }] }, FLOW_VIEW];
    apiViews = [{ ...API_VIEW, nodes: [...API_VIEW.nodes, { ...FLOW_NODE, id: 'api-flow' }] }, FLOW_VIEW];
    const drawn = (label: string, rev = 1): DiagramDocument => ({
        version: 1,
        rev,
        meta: { title: 'Flow', direction: 'right' },
        nodes: [{ id: 'only', label }],
        groups: [],
        edges: []
    });
    const showBothFlows = async (): Promise<void> => {
        await showMainCanvas();
        await until(() => node('api-flow') !== null && node('shop-flow') !== null);
    };
    await open([BOTH]);
    machine.answer('diagram.open', ({ projectId }) => ({ document: drawn(projectId === API.projectId ? 'Orders' : 'Shops') }));
    await showBothFlows();
    await until(() => node('api-flow')!.textContent!.includes('Orders') && node('shop-flow')!.textContent!.includes('Shops'));

    await act(async () => machine.emit('diagram.changed', { projectId: API.projectId, viewId: FLOW_VIEW.id, document: drawn('Invoices', 2) }));
    await until(() => node('api-flow')!.textContent!.includes('Invoices'));
    expect(node('shop-flow')!.textContent).toContain('Shops');
});

test('a view that lands later shows in the project it was asked for, though another one is in front by then', async () => {
    const guest = await showBoth();
    await press(node('api-note')!);
    showViewWhenItLands('later', guest);
    await press(node('shop-note')!);

    const later = { ...canvasView('Later', 'later-note'), id: 'later' };
    apiViews = [API_VIEW, later];
    await act(async () => defaultDocumentStore.getState().renameView('main', 'Shops'));
    await act(async () => machine.emit('project.changed', { projectId: API.projectId, document: { ...documentOf(apiViews), rev: 2 } } as never));
    await until(() => guest.document.getState().views.length === 2);
    await until(() => defaultProjectStore.getState().current?.projectId === API.projectId);

    await until(() => node('later-note') !== null);
});

test('a project another window has keeps this main canvas for the next time', async () => {
    const guest = await showBoth();
    const stored = shownMainCanvas(MACHINE, API.projectId);
    stored.write({ id: 'other', camera: null });
    const opened: unknown[][] = [];
    const before = window.ruimteDesktop;
    window.ruimteDesktop = { claimWindow: async () => false, openWindow: (...args: unknown[]) => void opened.push(args) } as unknown as DesktopBridge;

    try {
        expect(await act(() => openInWindow(guest, () => undefined, 'main'))).toBe('elsewhere');
    } finally {
        window.ruimteDesktop = before;
    }

    expect(stored.read()).toEqual({ id: 'other', camera: null });
    expect(opened).toEqual([[`${MACHINE}:${API.projectId}`, 'main']]);
    expect(defaultProjectStore.getState().current?.projectId).toBe(FAKE_PROJECT.projectId);
});

test('the menu of a node acts on that node, though the project in front has one with the same id', async () => {
    const twin = { ...SHOP_VIEW.nodes[0]!, id: 'twin' };
    shopViews = [{ ...SHOP_VIEW, nodes: [...SHOP_VIEW.nodes, twin] }];
    apiViews = [{ ...API_VIEW, nodes: [...API_VIEW.nodes, twin] }];
    const guest = await showBoth();
    await press(node('shop-note')!);

    await openContextMenu(cellOf('api-note').querySelector('[data-node-id="twin"]')!);
    await clickOn(menuItem('Connect to'));

    await until(() => guest.canvases.peek('main')!.getState().linkDraft !== null);
    expect(defaultWorkspaceStores.canvases.peek('main')!.getState().linkDraft).toBeNull();
});
