import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { MainCanvas, ProcessGroup, ProjectCanvasView, ProjectNode } from '@ruimte/contracts';
import { act } from 'react';
import { duplicateNodeAction } from '@/action-port/person-actions';
import { foldList } from '@/clients/project/list';
import { openSidebarTarget } from '@/project/sidebar-navigation';
import { defaultDocumentStore, useDocument } from '@/state/document';
import { placeOf } from '@/state/places';
import { useProject } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { clientsOf } from '@/workspace/connections';
import { menuItem, openCanvasPage, openContextMenu, type CanvasPage } from '../../testing/canvas-page';
import { clickOn, until } from '../../testing/dom';
import { button, buttonWithText } from '../../testing/dom-helpers';
import { FakeMachine } from '../../testing/fake-machine';
import { claudeProvider } from '../../testing/fake-provider';
import { FAKE_PROJECT } from '../../testing/fake-workspace';
import { keepMainCanvases, type KeptMainCanvases } from '../../testing/main-canvases';
import { canvasOf, noteNode, projectSummary, terminalNode } from '../../testing/project-fixtures';

const MACHINE = 'fake-machine';
const CHATS = { ...projectSummary('project-chats', 'Chats', '/home/chats'), scratch: true };
const GROUND = { projectId: CHATS.projectId, viewId: 'ground' };
const BOTH: MainCanvas = {
    id: 'both',
    rev: 1,
    name: 'Launch',
    members: [
        { projectId: FAKE_PROJECT.projectId, viewId: 'front', x: 0, y: 0 },
        { projectId: FAKE_PROJECT.projectId, viewId: 'back', x: 1000, y: 0 }
    ]
};
const VIEWS = [canvasOf('front', [noteNode('front-note')]), canvasOf('back', [noteNode('back-note')])];

let machine: FakeMachine;
let kept: KeptMainCanvases;
let canvas: CanvasPage;

function groundOf(nodes: ProjectNode[]): ProjectCanvasView {
    return canvasOf('ground', nodes, { name: 'Main canvas', mainCanvas: 'both' });
}

/* The main canvas on screen, with these nodes of its own; null is a main canvas that never had any. */
async function open(nodes: ProjectNode[] | null): Promise<void> {
    machine = new FakeMachine();
    machine.answer('provider.list', () => ({ providers: [claudeProvider()] }));
    machine.answer('agent.children', () => ({ nodeIds: [] }));
    kept = keepMainCanvases(machine, [nodes === null ? BOTH : { ...BOTH, ground: GROUND }], () => GROUND);
    canvas = await openCanvasPage(machine, VIEWS, 'front-note');
    machine.answer('project.open', ({ projectId }) => {
        const summary = projectId === CHATS.projectId ? CHATS : FAKE_PROJECT;

        return {
            summary,
            document: { version: 3, rev: 1, name: summary.name, color: summary.color, views: summary === CHATS ? [groundOf(nodes ?? [])] : VIEWS },
            local: { activeViewId: null, views: {} }
        } as never;
    });
    machine.answer('project.list', () => ({ projects: [FAKE_PROJECT, CHATS] }));
    await act(async () => foldList(MACHINE, [FAKE_PROJECT, CHATS]));
}

function row(id: string): HTMLElement | null {
    return canvas.page.host.querySelector<HTMLElement>(`[data-sidebar-row$="${id}"]`);
}

function node(id: string): HTMLElement | null {
    return canvas.page.host.querySelector<HTMLElement>(`[data-node-id="${id}"]`);
}

async function showMainCanvas(own: string | null): Promise<void> {
    await until(() => row('main-canvas:both') !== null);
    await clickOn(row('main-canvas:both'));
    await until(() => (own === null ? node('back-note') : node(own)) !== null);
}

async function takeApart(): Promise<void> {
    await openContextMenu(row('main-canvas:both')!);
    await clickOn(menuItem('Take apart'));
}

function question(): string | null {
    return document.querySelector('[role="dialog"]')?.textContent ?? null;
}

function groupOf(nodeId: string, names: string[]): ProcessGroup {
    return {
        id: nodeId,
        kind: 'terminal',
        nodeId,
        cpu: null,
        memory: null,
        diskRead: null,
        diskWrite: null,
        hidden: 0,
        processes: ['zsh', ...names].map((name, index) => ({
            pid: 100 + index,
            startTime: 1,
            ppid: index === 0 ? 1 : 100,
            name,
            path: null,
            readable: true,
            cpu: null,
            memory: null,
            diskRead: null,
            diskWrite: null,
            family: null,
            depth: index === 0 ? 0 : 1
        }))
    };
}

beforeEach(() => {
    localStorage.clear();
    useToasts.setState({ toasts: [] });
});

afterEach(async () => {
    await canvas.close();
});

test('a note added with no canvas in use goes on the main canvas itself, in no frame and in no project of a canvas', async () => {
    await open(null);
    await showMainCanvas(null);

    await clickOn(button('Add'));
    await clickOn(menuItem('Note'));
    await until(() => kept.list()[0]?.ground !== undefined && placeOf(CHATS.projectId) !== null);
    const chats = placeOf(CHATS.projectId)!;
    await until(() => Object.keys(chats.canvases.peek('ground')?.getState().nodes ?? {}).length === 1);
    await clientsOf(chats).projects.flush();

    expect(machine.requests('project.save').map(({ projectId }) => projectId)).toEqual([CHATS.projectId]);
    expect(kept.list()[0]?.members).toHaveLength(2);
});

test('taking it apart names what goes on in Chats and what closes, with what a terminal still runs', async () => {
    await open([
        { ...terminalNode('server'), title: 'Server' },
        { id: 'plan', kind: 'chat', title: 'Plan the launch', x: 0, y: 400, w: 300, h: 200 },
        { ...noteNode('todo', 400, 400), title: 'To do' }
    ]);
    machine.answer('processes.subscribe', () => ({
        supported: true,
        fineIntervalMs: 2000,
        coarseIntervalMs: 300_000,
        fine: [],
        coarse: [],
        sample: { at: 1, scope: 'ruimte' as const, machine: {} as never, groups: [groupOf('server', ['vite'])], fine: null, coarse: null, reset: false }
    }));
    await showMainCanvas('todo');

    await takeApart();
    await until(() => question()?.includes('End “Launch”?') === true);

    expect(question()).toContain('This chat goes on in Chats: Plan the launch.');
    expect(question()).toContain('Server, still running vite');
    expect(question()).toContain('To do');
    expect(question()).toContain('not what closed');
    expect(machine.requests('processes.unsubscribe')).toHaveLength(1);
    expect(machine.requests('canvas.saveMainCanvases')).toEqual([]);

    await clickOn(buttonWithText('Cancel'));
    await until(() => question() === null);
    expect(kept.list()).toHaveLength(1);

    await takeApart();
    await until(() => question() !== null);
    await clickOn(buttonWithText('End main canvas'));
    await until(() => kept.list().length === 0);
    expect(machine.requests('canvas.saveMainCanvases')).toMatchObject([{ changes: [{ content: null, confirmed: ['server', 'plan', 'todo'] }] }]);
});

test('it is asked again when something was put there while the person looked', async () => {
    const todo = { ...noteNode('todo'), title: 'To do' };
    await open([todo]);
    await showMainCanvas('todo');
    await takeApart();
    await until(() => question() !== null);

    kept.standsOnIt(['todo', 'late']);
    const views = [groundOf([todo, { ...noteNode('late', 400, 0), title: 'Latecomer' }])];
    await act(async () =>
        machine.emit('project.changed', {
            projectId: CHATS.projectId,
            document: { version: 3, rev: 2, name: CHATS.name, color: CHATS.color, views }
        } as never)
    );
    expect(question()).not.toContain('Latecomer');
    await clickOn(buttonWithText('End main canvas'));

    await until(() => question()?.includes('Latecomer') === true);
    expect(kept.list()).toHaveLength(1);
    await clickOn(buttonWithText('End main canvas'));
    await until(() => kept.list().length === 0);
});

test('a chat that works on another machine is among what closes', async () => {
    await open([{ id: 'afar', kind: 'chat', title: 'Work afar', x: 0, y: 0, w: 300, h: 200, machine: 'machine-b' }]);
    await showMainCanvas('afar');

    await takeApart();
    await until(() => question() !== null);

    expect(question()).toContain('Work afar');
    expect(question()).not.toContain('in Chats: Work afar');
});

test('taking a canvas off asks too when only one canvas would be left', async () => {
    await open([noteNode('todo')]);
    await showMainCanvas('todo');

    await openContextMenu(row('view:front')!);
    await clickOn(menuItem('Remove from main canvas'));
    await until(() => question() !== null);
    await clickOn(buttonWithText('Cancel'));

    await until(() => question() === null);
    expect(kept.list()[0]?.members).toHaveLength(2);
});

test('nothing is asked once the main canvas itself is empty', async () => {
    await open([]);
    await showMainCanvas(null);

    await takeApart();
    await until(() => kept.list().length === 0);

    expect(question()).toBeNull();
});

test('a main canvas stays when what stands on it cannot be read', async () => {
    await open([noteNode('todo')]);
    machine.answer('project.open', () => {
        throw new Error('No such project');
    });
    await showMainCanvas(null);

    await takeApart();
    await until(() => useToasts.getState().toasts.some(({ title }) => title === 'Could not change the main canvas'));

    expect(kept.list()).toHaveLength(1);
});

test('going to a node of the main canvas itself from the grid shows the main canvas, not the project that holds it', async () => {
    await open([noteNode('todo')]);
    expect(defaultDocumentStore.getState().plane).toBeNull();

    await act(() => openSidebarTarget({ endpointId: MACHINE, projectId: CHATS.projectId, viewId: 'ground', nodeId: 'todo' }));

    expect(defaultDocumentStore.getState().plane?.id).toBe('both');
    expect(useProject.getState().current?.projectId).toBe(CHATS.projectId);
    expect(useDocument.getState().plane?.focused).toBe('ground');
});

test('a duplicated terminal gets a folder of its own, and one in another folder stays there', async () => {
    await open([
        { ...terminalNode('own'), cwd: '/home/chats/own' },
        { ...terminalNode('shared', 600, 0), cwd: '/work/shop' }
    ]);
    await showMainCanvas('own');
    const chats = placeOf(CHATS.projectId)!;
    const nodes = () => chats.canvases.peek('ground')!.getState().nodes;

    for (const [id, folderOf] of [
        ['own', (copyId: string) => `/home/chats/${copyId}`],
        ['shared', () => '/work/shop']
    ] as const) {
        const before = new Set(Object.keys(nodes()));
        await act(async () => duplicateNodeAction('ground', id, chats));
        await until(() => Object.keys(nodes()).length === before.size + 1);
        const copy = Object.values(nodes()).find((candidate) => !before.has(candidate.id))!;
        expect(copy.cwd).toBe(folderOf(copy.id));
    }
});
