import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ManualClock } from '@adecore/agents/testing';
import type { ProjectCanvasView, ProjectContent } from '@ruimte/contracts';
import { ensureScratchProject } from '../chat/scratch-project.ts';
import { chatNode } from '../testing/canvas-content.ts';
import { bootTestDaemon, invokeTool, itemsOf, releasedProject, stopAll, type TestDaemon } from '../testing/test-daemon.ts';

function board(id: string, chat: string, title: string): ProjectCanvasView {
    return { kind: 'canvas', id, name: id, nodes: [chatNode(chat, title, 0)], texts: [], edges: [], layouts: [] };
}

const SHOP: ProjectContent = {
    name: 'shop',
    color: '#123456',
    views: [
        { kind: 'chat', id: 'loose', name: 'Lead', node: { provider: 'claude' } },
        board('left', 'chat-left', 'Left'),
        board('right', 'chat-right', 'Right'),
        board('apart', 'chat-apart', 'Apart')
    ]
};
const API: ProjectContent = {
    name: 'api',
    color: '#654321',
    views: [
        { kind: 'chat', id: 'their-chat', name: 'Endpoints', node: { provider: 'claude' } },
        { kind: 'design', id: 'their-design', name: 'Portal', path: 'designs/portal', node: { provider: 'claude' } }
    ]
};

let place: Awaited<ReturnType<typeof releasedProject>>;
let otherId: string;
let daemons: TestDaemon[];

async function boot(): Promise<TestDaemon> {
    const daemon = await bootTestDaemon({ home: place.home, store: place.store, clock: new ManualClock(), installed: ['claude'] });
    daemons.push(daemon);

    return daemon;
}

beforeEach(async () => {
    daemons = [];
    place = await releasedProject('ruimte-agent-talk-', SHOP);
    const folder = join(place.root, 'api');
    await mkdir(folder);
    const { summary, document } = await place.store.openProject({ folder });
    otherId = summary.projectId;
    await place.store.save(otherId, document.rev, API);
    place.store.release(otherId);
});

afterEach(() => stopAll(daemons, place.store, place.root));

/* Sends a message that points at `id`, and answers whether the thread keeps the reference. */
async function pointedAt(daemon: TestDaemon, chatId: string, id: string): Promise<boolean> {
    await daemon.chats.create({ chatId, provider: 'claude', cwd: place.folder });
    await daemon.chats.send(chatId, `ask #${id}`, { references: [id] });
    await daemon.until(() => daemon.chats.get(chatId)?.info.activeTurnId === null);
    const asked = itemsOf(daemon, chatId).findLast((item) => item.kind === 'user');

    return asked?.kind === 'user' && asked.references?.includes(id) === true;
}

test('a # with the switch off opens a message to a chat of another project, which answers after a restart too', async () => {
    const daemon = await boot();
    expect((await invokeTool(daemon, 'loose', 'notify', { id: 'their-chat', text: 'hi' }))[0]).toStartWith('refused\tunknown-node\t');
    expect(await pointedAt(daemon, 'loose', 'their-chat')).toBe(true);
    expect((await invokeTool(daemon, 'loose', 'notify', { id: 'their-chat', text: 'hi' }))[0]).toStartWith('notified\ttheir-chat\t');
    // It opens no reading, by the reference or by the project.
    expect((await invokeTool(daemon, 'loose', 'context_read', { id: 'their-chat' }))[0]).toStartWith('refused\t');
    expect((await invokeTool(daemon, 'loose', 'context_read', { id: 'their-chat', project: otherId }))[0]).toStartWith('refused\tprojects-not-reachable\t');

    await daemon.stop();
    daemons = [];
    const again = await boot();
    expect((await invokeTool(again, 'their-chat', 'notify', { id: 'loose', text: 'done' }))[0]).toStartWith('notified\tloose\t');
    expect((await invokeTool(again, 'their-chat', 'notify', { id: 'chat-left', text: 'hi' }))[0]).toStartWith('refused\tunknown-node\t');
});

/* Closes the other project, puts `checkout` in it and in an open copy of it, and answers the copy. */
async function closedWithOpenCopy(checkout: ProjectContent): Promise<string> {
    await place.store.mutate(otherId, () => ({ content: checkout, result: null }));
    await place.store.closeProject(otherId, 'client-1');
    const folder = join(place.root, 'api-copy');
    await mkdir(folder);
    const { summary, document } = await place.store.openProject({ folder });
    await place.store.save(summary.projectId, document.rev, checkout);
    place.store.release(summary.projectId);

    return summary.projectId;
}

function onMainCanvas(daemon: TestDaemon, canvases: Array<{ projectId: string; viewId: string }>): Promise<unknown> {
    return daemon.bundles.projects.mainCanvases.save([
        { id: 'm', baseRev: null, content: { members: canvases.map((canvas, i) => ({ ...canvas, x: i * 900, y: 0 })) } }
    ]);
}

test('a # to a chat two checkouts hold opens the open one, though the closed one is known first', async () => {
    const copyId = await closedWithOpenCopy({ name: 'api', color: '#654321', views: [board('work', 'chat-work', 'Builder')] });
    const daemon = await boot();
    expect(place.store.index.projectsPlacing('chat-work')).toEqual([otherId, copyId]);
    await onMainCanvas(daemon, [
        { projectId: place.projectId, viewId: 'left' },
        { projectId: copyId, viewId: 'work' }
    ]);

    expect(await pointedAt(daemon, 'chat-left', 'chat-work')).toBe(true);
    expect((await invokeTool(daemon, 'chat-left', 'notify', { id: 'chat-work', text: 'hi' }))[0]).toStartWith('notified\tchat-work\t');
});

test('a chat two checkouts hold sends from the open one, though the closed one is known first', async () => {
    const copyId = await closedWithOpenCopy({
        name: 'api',
        color: '#654321',
        views: [board('work', 'chat-work', 'Builder'), board('review', 'chat-review', 'Reviewer')]
    });
    const daemon = await boot();
    expect(place.store.index.locate('chat-work')?.projectId).toBe(otherId);
    await onMainCanvas(daemon, [
        { projectId: copyId, viewId: 'work' },
        { projectId: copyId, viewId: 'review' },
        { projectId: place.projectId, viewId: 'left' }
    ]);

    for (const id of ['chat-review', 'chat-left']) {
        expect(await pointedAt(daemon, 'chat-work', id)).toBe(true);
        expect((await invokeTool(daemon, 'chat-work', 'notify', { id, text: 'hi' }))[0]).toStartWith(`notified\t${id}\t`);
    }

    await daemon.bundles.machine.identity.setSwitches({ reachOpenProjects: true });
    const listed = (await invokeTool(daemon, 'chat-work', 'view_list', {})).filter((line) => line.startsWith('on_main_canvas\t'));
    expect(listed.map((line) => line.split('\t')[1])).toEqual(['chat-review', 'chat-left']);
});

test('a chat on a canvas keeps a # to another project only where it opens something', async () => {
    const daemon = await boot();
    expect(await pointedAt(daemon, 'chat-left', 'their-chat')).toBe(false);
});

test('a # opens a message to the other canvas of a main canvas, and to none outside it', async () => {
    const daemon = await boot();
    await onMainCanvas(
        daemon,
        ['left', 'right'].map((viewId) => ({ projectId: place.projectId, viewId }))
    );
    await pointedAt(daemon, 'chat-left', 'chat-right');
    await pointedAt(daemon, 'chat-left', 'chat-apart');

    expect((await invokeTool(daemon, 'chat-left', 'notify', { id: 'chat-right', text: 'hi' }))[0]).toStartWith('notified\tchat-right\t');
    expect((await invokeTool(daemon, 'chat-left', 'notify', { id: 'chat-apart', text: 'hi' }))[0]).toStartWith('refused\tnot-on-your-canvas\t');
    expect((await invokeTool(daemon, 'chat-right', 'notify', { id: 'chat-left', text: 'yes' }))[0]).toStartWith('notified\tchat-left\t');
});

test('a chat on the main canvas itself messages the chats on its canvases, which answer, and one there needs a # to start', async () => {
    const { projectId } = await ensureScratchProject(place.store, async () => false);
    const ground = { ...board('ground', 'chat-itself', 'Lead'), mainCanvas: 'm' };
    await place.store.mutate(projectId, (content) => ({ content: { ...content, views: [...content.views, ground] }, result: null }));
    // As the machine kept it: `makeGround` asks git where Chats lies, which no unit test does.
    const members = ['left', 'right'].map((viewId) => ({ projectId: place.projectId, viewId, x: 0, y: 0 }));
    await writeFile(
        join(place.home, 'main-canvases.json'),
        JSON.stringify({ mainCanvases: [{ id: 'm', rev: 1, members, ground: { projectId, viewId: 'ground' } }] })
    );
    const daemon = await boot();

    expect((await invokeTool(daemon, 'chat-itself', 'notify', { id: 'chat-left', text: 'hi' }))[0]).toStartWith('notified\tchat-left\t');
    expect((await invokeTool(daemon, 'chat-left', 'notify', { id: 'chat-itself', text: 'yes' }))[0]).toStartWith('notified\tchat-itself\t');
    expect((await invokeTool(daemon, 'chat-itself', 'notify', { id: 'chat-apart', text: 'hi' }))[0]).toStartWith('refused\tunknown-node\t');
    expect((await invokeTool(daemon, 'chat-right', 'notify', { id: 'chat-itself', text: 'hi' }))[0]).toStartWith('refused\tnot-on-your-canvas\t');
    expect(await pointedAt(daemon, 'chat-right', 'chat-itself')).toBe(true);
    expect((await invokeTool(daemon, 'chat-right', 'notify', { id: 'chat-itself', text: 'hi' }))[0]).toStartWith('notified\tchat-itself\t');
});

test('what a # may point at elsewhere is every view while agents reach all open projects, else the terminals and chats', async () => {
    const daemon = await boot();
    const names = async () => {
        const answer = await daemon.request('project.referables', {});
        const { projects } = (answer as unknown as { result: { projects: Array<{ project: { name: string }; items: Array<{ id: string }> }> } }).result;

        return Object.fromEntries(projects.map(({ project, items }) => [project.name, items.map((item) => item.id)]));
    };

    expect(await names()).toMatchObject({ shop: ['loose', 'chat-left', 'chat-right', 'chat-apart'], api: ['their-chat', 'their-design'] });
    await daemon.bundles.machine.identity.setSwitches({ reachOpenProjects: true });
    expect((await names())['shop']).toEqual(['loose', 'left', 'chat-left', 'right', 'chat-right', 'apart', 'chat-apart']);
});
