import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { canvasFrame, isCanvasView, PLACEMENT_GAP, rectsWithin, shiftedFrame, type NodeRect, type ProjectCanvasView } from '@ruimte/contracts';
import { agentHostFixture, box, madeId, TOKENS, type CanvasFixture } from './agent-host-fixture-test-helpers.ts';

let fx: CanvasFixture;
let chatsId: string;
let frames: { wide: NodeRect; below: NodeRect };

/* An agent on the main canvas itself at (0, 0), a wide canvas right beside it and another one under it. */
beforeEach(async () => {
    fx = await agentHostFixture();
    await fx.store.mutate(fx.projectId, (content) => ({
        content: {
            ...content,
            views: content.views.map((view) =>
                isCanvasView(view) && view.id === 'board' ? { ...view, nodes: [box('far-left', 0, 0), box('far-right', 4000, 0, { h: 900 })] } : view
            )
        },
        result: null
    }));
    const nodes = [box('chat-itself', 0, 0, { kind: 'chat', title: 'Lead' }), box('frame', 0, -1000, { kind: 'group', w: 1200, h: 400 })];
    const ground = await fx.openGround('m', nodes);
    chatsId = ground.projectId;
    const wide = { projectId: fx.projectId, viewId: 'board', x: 300, y: 0 };
    const below = { projectId: fx.projectId, viewId: 'main', x: 0, y: 1200 };
    fx.mainCanvases = [{ id: 'm', rev: 1, members: [wide, below], ground }];
    frames = {
        wide: shiftedFrame(canvasFrame(await canvasOf(fx.projectId, 'board')), wide),
        below: shiftedFrame(canvasFrame(await canvasOf(fx.projectId, 'main')), below)
    };
    TOKENS['itself'] = 'chat-itself';
});

afterEach(async () => {
    delete TOKENS['itself'];
    await fx.dispose();
});

async function canvasOf(projectId: string, viewId: string): Promise<ProjectCanvasView> {
    return (await fx.store.read(projectId)).views.filter(isCanvasView).find((view) => view.id === viewId)!;
}

async function placed(id: string): Promise<NodeRect> {
    return (await canvasOf(chatsId, 'ground')).nodes.find((node) => node.id === id)!;
}

function expectClear(rect: NodeRect): void {
    expect([frames.wide, frames.below].filter((frame) => rectsWithin(rect, frame, PLACEMENT_GAP))).toEqual([]);
}

describe('what an agent adds on a main canvas itself stands clear of its canvases', () => {
    test('a note goes past the wide canvas beside the agent', async () => {
        const note = await placed(await madeId(fx.invoke('node_new', { kind: 'note' }, 'itself')));

        expectClear(note);
        expect(note).toMatchObject({ x: frames.wide.x + frames.wide.w + PLACEMENT_GAP, y: 0 });
    });

    test('so does an agent it starts', async () => {
        const agent = await placed(await madeId(fx.invoke('agent_start', { cli: 'claude' }, 'itself')));

        expectClear(agent);
        expect(agent).toMatchObject({ x: frames.wide.x + frames.wide.w + PLACEMENT_GAP, y: 0 });
    });

    test('and a whole team with its group', async () => {
        const roles = ['Research', 'Build'].map((title) => ({ title, prompt: title, provider: 'claude' }));
        expect((await fx.invoke('agent_team', { label: 'Team', roles: JSON.stringify(roles) }, 'itself')).status).toBe(200);
        const added = (await canvasOf(chatsId, 'ground')).nodes.filter(({ id }) => id !== 'chat-itself' && id !== 'frame');

        expect(added.map(({ kind }) => kind).toSorted()).toEqual(['chat', 'chat', 'group']);
        added.forEach(expectClear);
    });

    test('beside a node or on a side of it, the first free place in that direction', async () => {
        expectClear(await placed(await madeId(fx.invoke('node_new', { kind: 'note', beside: 'chat-itself' }, 'itself'))));
        expectClear(await placed(await madeId(fx.invoke('agent_start', { cli: 'claude', beside: 'chat-itself' }, 'itself'))));

        for (const side of ['right', 'below']) {
            expectClear(await placed(await madeId(fx.invoke('node_new', { kind: 'note', side }, 'itself'))));
            expectClear(await placed(await madeId(fx.invoke('node_new', { kind: 'note', side, beside: 'chat-itself' }, 'itself'))));
        }
    });

    test('an agent in a group that reaches over a canvas goes to a free place in the group', async () => {
        await fx.store.mutate(chatsId, (content) => ({
            content: {
                ...content,
                views: content.views.map((view) =>
                    isCanvasView(view) ? { ...view, nodes: view.nodes.map((node) => (node.id === 'frame' ? { ...node, x: 400, y: -200 } : node)) } : view
                )
            },
            result: null
        }));

        expectClear(await placed(await madeId(fx.invoke('agent_start', { cli: 'claude', group: 'frame' }, 'itself'))));
    });

    test('a node it lays out beside itself, and nodes it arranges there', async () => {
        const id = await madeId(fx.invoke('node_new', { kind: 'note' }, 'itself'));

        expect((await fx.invoke('node_layout', { json: JSON.stringify([{ id, beside: 'chat-itself' }]) }, 'itself')).status).toBe(200);
        expectClear(await placed(id));
        expect((await fx.invoke('node_arrange', { nodes: id, beside: 'chat-itself', side: 'below' }, 'itself')).status).toBe(200);
        expectClear(await placed(id));
    });

    test('a canvas that cannot be read keeps the least frame at its place, and the call goes on', async () => {
        const gone = { projectId: 'gone', viewId: 'main', x: 300, y: 0 };
        fx.mainCanvases = fx.mainCanvases.map((mainCanvas) => ({ ...mainCanvas, members: [gone, mainCanvas.members[1]!] }));

        expect(await placed(await madeId(fx.invoke('node_new', { kind: 'note' }, 'itself')))).toMatchObject({ x: 300 + 480 + PLACEMENT_GAP, y: 0 });
    });
});

test('on a canvas of the main canvas nothing else is in the way', async () => {
    const id = await madeId(fx.invoke('node_new', { kind: 'note' }));

    expect((await canvasOf(fx.projectId, 'main')).nodes.find((node) => node.id === id)).toMatchObject({ x: 560 + PLACEMENT_GAP, y: 0 });
});
