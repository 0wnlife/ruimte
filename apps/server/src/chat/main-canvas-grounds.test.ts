import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { isGroundView, isUnlistedView, projectSidebarViews, type MainCanvasGround, type ProjectNode, type ProjectView } from '@ruimte/contracts';
import { isDirectory } from '../disk/is-directory.ts';
import { projectOverlays } from '../projects/overlays.ts';
import { OUTSIDE_CHECKOUT, projectLinks } from '../projects/project-file-test-helpers.ts';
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
        { ...FRAME, kind: 'chat', id: 'ask', title: 'Ask' }
    ]);

    await grounds.end('m', ground);

    const views = await viewsOf(ground);
    expect(views.map((view) => view.id)).toEqual(['ask', 'plan', before, kept.viewId]);
    expect(views.find((view) => view.id === 'plan')).toMatchObject({ kind: 'chat', name: 'Plan', node: { provider: 'claude', cwd: own, resume: 'session-1' } });
    expect(views.find((view) => view.id === 'ask')).toMatchObject({ node: { cwd: join(store.scratchFolder, 'ask') } });
    expect(ended).toEqual(['terminal shell']);

    // A stop after this write and before the main canvas went leaves an end that is asked for again.
    await grounds.end('m', ground);
    expect(await viewsOf(ground)).toHaveLength(4);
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
