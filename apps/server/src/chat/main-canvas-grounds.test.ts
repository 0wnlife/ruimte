import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import {
    emptyCanvasView,
    isGroundView,
    isUnlistedView,
    projectSidebarViews,
    type MainCanvasGround,
    type ProjectNode,
    type ProjectView
} from '@ruimte/contracts';
import { isDirectory } from '../disk/is-directory.ts';
import type { GroundEnding } from '../projects/main-canvas-store.ts';
import { projectOverlays } from '../projects/overlays.ts';
import { OUTSIDE_CHECKOUT, projectLinks, UNSYNCED_WRITE_IO } from '../projects/project-file-test-helpers.ts';
import { ProjectStore } from '../projects/project-store.ts';
import { MainCanvasGrounds } from './main-canvas-grounds.ts';
import { newScratchChat } from './scratch-project.ts';

const FRAME = { x: 0, y: 0, w: 300, h: 200 };

let root: string;
let store: ProjectStore;
let grounds: MainCanvasGrounds;
let ended: string[];

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-grounds-')));
    store = new ProjectStore(join(root, 'home'), projectLinks(), projectOverlays(join(root, 'home')), new FakeWatch());
    ended = [];
    grounds = new MainCanvasGrounds({
        store,
        endSession: async (kind, nodeId) => void ended.push(`${kind} ${nodeId}`),
        insideCheckout: OUTSIDE_CHECKOUT.insideCheckout
    });
});

afterEach(async () => {
    store.closeAll();
    await rm(root, { recursive: true, force: true });
});

/* The end of the main canvas `m`, of which the person was shown these. */
function ending(...confirmed: string[]): GroundEnding[] {
    return [{ mainCanvasId: 'm', confirmed }];
}

async function viewsOf({ projectId }: MainCanvasGround): Promise<ProjectView[]> {
    return (await store.read(projectId)).views;
}

async function put({ projectId, viewId }: MainCanvasGround, nodes: ProjectNode[]): Promise<void> {
    await store.mutate(projectId, (content) => ({
        content: { ...content, views: content.views.map((view) => (view.id === viewId && view.kind === 'canvas' ? { ...view, nodes } : view)) },
        result: undefined
    }));
}

test('a main canvas has one ground, which no list of Chats shows', async () => {
    const [first, again] = await Promise.all([grounds.make('m'), grounds.make('m')]);
    const other = await grounds.make('n');
    const views = await viewsOf(first);

    expect(again).toEqual(first);
    expect(other.viewId).not.toBe(first.viewId);
    expect(views.filter(isGroundView).map((view) => view.mainCanvas)).toEqual(['m', 'n']);
    expect(views.every((view) => isUnlistedView(view))).toBe(true);
    expect(projectSidebarViews(views, [])).toEqual([]);
});

test('its chats go on in Chats under the same id and in the same folder, and every other node closes', async () => {
    const { viewId: before } = await newScratchChat(store, {}, OUTSIDE_CHECKOUT);
    const ground = await grounds.make('m');
    const kept = await grounds.make('n');
    const own = join(store.scratchFolder, 'plan');
    await put(ground, [
        { ...FRAME, kind: 'chat', id: 'plan', title: 'Plan', provider: 'claude', cwd: own, resume: 'session-1' },
        { ...FRAME, kind: 'terminal', id: 'shell', title: 'Shell' },
        { ...FRAME, kind: 'note', id: 'note', title: 'Note', body: 'later' },
        { ...FRAME, kind: 'chat', id: 'ask', title: 'Ask', cwd: join(store.scratchFolder, 'ask') }
    ]);

    await grounds.end(ending('plan', 'shell', 'note', 'ask'));

    const views = await viewsOf(ground);
    expect(views.map((view) => view.id)).toEqual(['ask', 'plan', before, kept.viewId]);
    expect(views.find((view) => view.id === 'plan')).toMatchObject({ kind: 'chat', name: 'Plan', node: { provider: 'claude', cwd: own, resume: 'session-1' } });
    expect(views.find((view) => view.id === 'ask')).toMatchObject({ node: { cwd: join(store.scratchFolder, 'ask') } });
    expect(ended).toEqual(['terminal shell']);
    // Neither ever started, and as a chat of Chats nothing makes its folder any more.
    expect(await isDirectory(own)).toBe(true);
    expect(await isDirectory(join(store.scratchFolder, 'ask'))).toBe(true);

    // A stop after this write and before the main canvas went leaves an end that is asked for again.
    await grounds.end(ending());
    expect(await viewsOf(ground)).toHaveLength(4);
});

test('a chat bound to another machine closes, since Chats keeps only chats of this one', async () => {
    const ground = await grounds.make('m');
    const chat: ProjectNode = { ...FRAME, kind: 'chat', id: 'afar', title: 'Afar' };
    await store.mutate(ground.projectId, (content) => ({
        content: { ...content, views: content.views.map((view) => (view.id === ground.viewId && view.kind === 'canvas' ? { ...view, nodes: [chat] } : view)) },
        result: undefined,
        bindMachines: new Map([['afar', 'machine-b']])
    }));

    await grounds.end(ending('afar'));

    expect(await viewsOf(ground)).toEqual([]);
    expect(ended).toEqual(['chat afar']);
});

test('nothing ends when something stands there that the person was not asked about', async () => {
    const ground = await grounds.make('m');
    const other = await grounds.make('n');
    await put(ground, [{ ...FRAME, kind: 'terminal', id: 'shell', title: 'Shell' }]);
    await put(other, [
        { ...FRAME, kind: 'terminal', id: 'build', title: 'Build' },
        { ...FRAME, kind: 'note', id: 'late', title: 'Late' }
    ]);

    // Two that end in one save end together or not at all.
    await expect(grounds.end([...ending('shell', 'gone'), { mainCanvasId: 'n', confirmed: ['build'] }])).rejects.toMatchObject({ code: 'ground-changed' });
    expect((await viewsOf(ground)).filter(isGroundView)).toHaveLength(2);
    expect(ended).toEqual([]);

    await grounds.end([...ending('shell', 'gone'), { mainCanvasId: 'n', confirmed: ['build', 'late'] }]);
    expect(await viewsOf(ground)).toEqual([]);
    expect(ended).toEqual(['terminal shell', 'terminal build']);
});

test('a write that fails ends no session', async () => {
    store.closeAll();
    let isFull = false;
    store = new ProjectStore(join(root, 'home'), projectLinks(), projectOverlays(join(root, 'home')), new FakeWatch(), {
        ...UNSYNCED_WRITE_IO,
        write: async (...args) => {
            if (isFull) {
                throw new Error('disk full');
            }

            await UNSYNCED_WRITE_IO.write(...args);
        }
    });
    grounds = new MainCanvasGrounds({
        store,
        endSession: async (kind, nodeId) => void ended.push(`${kind} ${nodeId}`),
        insideCheckout: OUTSIDE_CHECKOUT.insideCheckout
    });
    const ground = await grounds.make('m');
    await put(ground, [{ ...FRAME, kind: 'terminal', id: 'shell', title: 'Shell' }]);
    isFull = true;

    await expect(grounds.end(ending('shell'))).rejects.toThrow('disk full');
    expect(ended).toEqual([]);
});

test('a client that saves a document from before the end brings back an ordinary canvas of Chats', async () => {
    const ground = await grounds.make('m');
    await put(ground, [{ ...FRAME, kind: 'note', id: 'note', title: 'Note' }]);
    const stale = await store.read(ground.projectId);
    await grounds.end(ending('note'));
    const heard: string[] = [];
    store.subscribe('desktop', ({ event }) => heard.push(event));
    await store.openProject({ projectId: ground.projectId });
    store.hold('desktop', ground.projectId);

    await store.save(ground.projectId, await store.revision(ground.projectId), stale, undefined, 'desktop');

    const views = await viewsOf(ground);
    expect(views).toMatchObject([{ id: ground.viewId, name: 'Main canvas', nodes: [{ id: 'note' }] }]);
    expect(views.some((view) => isUnlistedView(view))).toBe(false);
    // It still has the canvas hidden, so it hears of its own save.
    expect(heard).toContain('project.changed');
});

test('no save of a client adds, changes or drops the mark, and it counts for nothing outside Chats', async () => {
    const ground = await grounds.make('m');
    await store.openProject({ projectId: ground.projectId });
    const { views, ...rest } = await store.read(ground.projectId);
    const plain: ProjectView = { ...emptyCanvasView('plain', 'Plain'), mainCanvas: 'x' };
    const marks = async (projectId: string) => (await store.read(projectId)).views.map((view) => [view.id, isGroundView(view) ? view.mainCanvas : null]);

    for (const mark of [{ mainCanvas: 'x' }, { mainCanvas: undefined }]) {
        const changed = views.map((view) => (view.kind === 'canvas' ? { ...view, ...mark } : view));
        await store.save(ground.projectId, await store.revision(ground.projectId), { ...rest, views: [...changed, plain] });
        expect(await marks(ground.projectId)).toEqual([
            [ground.viewId, 'm'],
            ['plain', null]
        ]);
    }

    const folder = join(root, 'shop');
    await mkdir(folder);
    const shop = await store.openProject({ folder });
    await store.mutate(shop.summary.projectId, (content) => ({ content: { ...content, views: [plain] }, result: undefined }));
    expect(await marks(shop.summary.projectId)).toEqual([['plain', null]]);
    expect(store.index.viewsOf(shop.summary.projectId)?.some((view) => isUnlistedView(view))).toBe(false);
});

test('a ground whose main canvas is gone becomes an ordinary canvas, with nothing on it closed', async () => {
    const gone = await grounds.make('m');
    const kept = await grounds.make('n');
    await put(gone, [{ ...FRAME, kind: 'terminal', id: 'shell', title: 'Shell' }]);

    expect(await grounds.release(new Set(['n']))).toEqual(new Map([['n', kept]]));

    const views = await viewsOf(gone);
    expect(views.filter(isGroundView).map(({ id }) => id)).toEqual([kept.viewId]);
    expect(views.find(({ id }) => id === gone.viewId)).toMatchObject({ name: 'Main canvas', nodes: [{ id: 'shell' }] });
    expect(ended).toEqual([]);
});

test('a node of a ground starts in a folder of its own, made when it starts', async () => {
    const { projectId, viewId } = await grounds.make('m');
    const own = join(store.scratchFolder, 'plan');

    // The node may start before the save that adds it.
    await grounds.prepareFolder('plan', own);
    expect(await isDirectory(own)).toBe(true);

    await grounds.prepareFolder('plan', join(store.scratchFolder, 'other'));
    await grounds.prepareFolder('plan', join(root, 'elsewhere', 'plan'));
    expect(await isDirectory(join(store.scratchFolder, 'other'))).toBe(false);
    expect(await isDirectory(join(root, 'elsewhere'))).toBe(false);

    // A chat of Chats whose folder someone deleted still says so.
    const { viewId: chat } = await newScratchChat(store, {}, OUTSIDE_CHECKOUT);
    await rm(join(store.scratchFolder, chat), { recursive: true });
    await grounds.prepareFolder(chat, join(store.scratchFolder, chat));
    expect(await isDirectory(join(store.scratchFolder, chat))).toBe(false);
    expect((await viewsOf({ projectId, viewId })).map((view) => view.id)).toContain(viewId);
});

test('a hidden design agent opened from a ground gets its own folder and its design folder, and reaches no more', async () => {
    const { projectId } = await grounds.make('m');
    const own = join(store.scratchFolder, 'designer');
    const design = '.ruimte/private/designs/board';
    await store.hiddenAgents.put({ projectId, openedBy: 'plan', node: { ...FRAME, kind: 'chat', id: 'designer', title: 'Designer', cwd: own }, design });

    await grounds.prepareFolder('designer', own);

    expect(await isDirectory(own)).toBe(true);
    expect(await isDirectory(join(store.scratchFolder, design))).toBe(true);
    expect(grounds.grantedBeside('designer', own)).toEqual([join(store.scratchFolder, design)]);
    expect(grounds.grantedBeside('designer', store.scratchFolder)).toEqual([]);
    expect(grounds.grantedBeside('plan', join(store.scratchFolder, 'plan'))).toEqual([]);
});
