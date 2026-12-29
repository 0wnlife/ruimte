import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ProjectCanvasView, ProjectNode, ProjectSummary } from '@ruimte/contracts';
import { act } from 'react';
import { useProjectList } from '@/state/project-list';
import { useUi } from '@/state/ui';
import { windowWorkspace } from '@/workspace/window';
import { menuItem, openCanvasPage, openContextMenu, savedNodes, type CanvasPage } from '../../testing/canvas-page';
import { chatInfoOf } from '../../testing/chat-info';
import { clickOn, openSubmenu, until } from '../../testing/dom';
import { FakeMachine } from '../../testing/fake-machine';

const ATLAS: ProjectSummary = {
    projectId: 'project-atlas',
    name: 'Atlas',
    color: '#000',
    folder: '/work/atlas',
    lastOpenedAt: 0,
    closedAt: null,
    available: true,
    icon: { kind: 'initial', value: 'A' },
    nameSource: 'chosen'
};
const BACKEND: ProjectSummary = { ...ATLAS, projectId: 'backend', name: 'Backend', folder: '/work/backend', icon: { kind: 'initial', value: 'B' } };
const ARCHIVE: ProjectSummary = { ...ATLAS, projectId: 'archive', name: 'Archive', folder: '/work/archive', closedAt: 1 };
const CHATS: ProjectSummary = { ...ATLAS, projectId: 'chats', name: 'Chats', folder: '/home/.ruimte/scratch', scratch: true };

const STARTED: ProjectNode = { id: 'started-chat', kind: 'chat', title: 'Started chat', x: 0, y: 0, w: 480, h: 520 };
const LOOSE: ProjectNode = { id: 'loose-chat', kind: 'chat', title: 'Loose chat', x: 0, y: 0, w: 480, h: 520 };
const PLACED: ProjectNode = {
    id: 'placed-shell',
    kind: 'terminal',
    title: 'Placed shell',
    x: 600,
    y: 0,
    w: 560,
    h: 360,
    runsIn: { projectId: BACKEND.projectId, name: BACKEND.name, folder: BACKEND.folder }
};
const MAIN: ProjectCanvasView = { kind: 'canvas', id: 'main', name: 'Main', nodes: [STARTED], texts: [], edges: [], layouts: [] };
const OTHER: ProjectCanvasView = { ...MAIN, id: 'other', name: 'Other', nodes: [LOOSE, PLACED] };

let machine: FakeMachine;
let canvas: CanvasPage;

function rowOf(nodeId: string): Element {
    return canvas.page.host.querySelector(`[data-sidebar-row$="node:other:${nodeId}"]`)!;
}

/* What crosses the wire, where a key set to undefined is gone and null stays. */
function sentNode(viewId: string, id: string): Record<string, unknown> | null {
    return JSON.parse(JSON.stringify(savedNodes(machine, viewId).find((node) => node.id === id) ?? null)) as Record<string, unknown> | null;
}

async function flush(): Promise<void> {
    await act(async () => windowWorkspace()!.connection.projects.flush());
}

beforeEach(async () => {
    machine = new FakeMachine();
    // The started chat has a record on the machine; the two on the other canvas started nothing.
    machine.answer('chat.list', () => ({ chats: [chatInfoOf(STARTED.id)] }) as never);
    machine.answer('chat.attach', ({ chatId }) => ({ info: chatInfoOf(chatId), items: [], seq: 0 }) as never);
    canvas = await openCanvasPage(machine, [MAIN, OTHER], STARTED.id);
    await act(async () => {
        useProjectList.getState().setProjects('fake-machine', [ATLAS, BACKEND, ARCHIVE, CHATS]);
        useUi.getState().setSidebarExpanded([OTHER.id]);
    });
    await until(() => canvas.page.host.querySelector('[data-sidebar-row$="node:other:loose-chat"]') !== null);
});

afterEach(() => canvas.close());

describe('the project a node runs in, from its menu', () => {
    test('offers the other open projects of this machine, never Chats or a closed one', async () => {
        await openContextMenu(rowOf(LOOSE.id));
        await openSubmenu('Run in project');
        expect(menuItem("This canvas's project")).not.toBeNull();
        expect(menuItem('Backend')).not.toBeNull();
        expect(menuItem('Archive')).toBeNull();
        expect(menuItem('Chats')).toBeNull();
        expect(menuItem('Atlas')).toBeNull();
    });

    test('moves a node that started nothing to another project in the next save', async () => {
        await openContextMenu(rowOf(LOOSE.id));
        await openSubmenu('Run in project');
        await clickOn(menuItem('Backend')!);
        await flush();
        expect(sentNode(OTHER.id, LOOSE.id)?.runsIn).toEqual({ projectId: 'backend', name: 'Backend', folder: '/work/backend' });
    });

    test("takes a placement back with runsIn null when it runs in this canvas's project again", async () => {
        await openContextMenu(rowOf(PLACED.id));
        await openSubmenu('Run in project');
        await clickOn(menuItem("This canvas's project")!);
        await flush();
        const sent = sentNode(OTHER.id, PLACED.id);
        expect(sent).not.toBeNull();
        expect(sent!.runsIn).toBeNull();
    });

    test('a started node cannot move, and says why', async () => {
        await openContextMenu(canvas.page.host.querySelector(`[data-node-id="${STARTED.id}"]`)!);
        const item = menuItem('Run in project');
        expect(item).not.toBeNull();
        expect(item!.getAttribute('aria-disabled') ?? item!.getAttribute('data-disabled')).not.toBeNull();
        expect(item!.getAttribute('aria-haspopup')).toBeNull();
    });
});
