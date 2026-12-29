import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { SETTING_LINE } from '../agent-calls/reach.ts';
import { agentHostFixture, box, type CanvasFixture, madeId, TOKENS } from './agent-host-fixture-test-helpers.ts';

let fx: CanvasFixture;

beforeEach(async () => {
    fx = await agentHostFixture();
});

afterEach(async () => {
    await fx.dispose();
});

describe('notify', () => {
    test('refuses a node that runs on another machine, where nothing would ever deliver it', async () => {
        const target = await madeId(fx.invoke('node_new', { kind: 'terminal' }));
        fx.elsewhere.add(target);
        const { status, lines } = await fx.invoke('notify', { id: target, text: 'hi' });
        expect(status).toBe(422);
        expect(lines[0]).toStartWith('refused\tnode-on-other-machine\t');
        expect(fx.notified).toEqual([]);
    });

    test('a message reaches a terminal of the project with no line to it', async () => {
        const [target, , , drawn] = (await fx.invoke('node_new', { kind: 'terminal', title: 'builder' })).lines[0]!.split('\t') as [
            string,
            string,
            string,
            string
        ];
        expect((await fx.invoke('link_delete', { edge_id: [drawn] })).lines[0]).toStartWith('deleted\t');

        const sent = await fx.invoke('notify', { id: target, text: 'the build is green' });
        expect(sent.status).toBe(200);
        expect(sent.lines).toEqual([`notified\t${target}\twaiting\t${fx.knobs.delivery.detail}\tbuilder`]);
        // The sender goes along by id, with its title only so the receiver can read the line.
        expect(fx.notified).toEqual([{ projectId: fx.projectId, targetId: target, from: 'term-1', fromTitle: 'shell', text: 'the build is green' }]);
    });

    test('a later chat of a design node sends along the lines of that node', async () => {
        await fx.withDesignNode([{ id: 'edge-d', from: 'design-1', to: 'term-1' }]);
        const sent = await fx.invoke('notify', { id: 'term-1', text: 'the header is done' }, 'later');
        expect(sent.status).toBe(200);
        // The message signs with the later chat's own name, not the node's.
        expect(fx.notified).toEqual([{ projectId: fx.projectId, targetId: 'term-1', from: 'later-1', fromTitle: 'Header', text: 'the header is done' }]);
    });

    test('a later chat of a design node takes a message, delivered to the chat itself', async () => {
        await fx.withDesignNode([]);
        expect((await fx.invoke('notify', { id: 'later-1', text: 'hi' })).status).toBe(200);
        expect(fx.notified).toEqual([{ projectId: fx.projectId, targetId: 'later-1', from: 'term-1', fromTitle: 'shell', text: 'hi' }]);
    });

    test('refuses a node that is not there, is not an agent, or is the caller itself', async () => {
        const unknown = await fx.invoke('notify', { id: 'nowhere', text: 'hi' });
        expect(unknown.lines[0]).toBe(
            'refused\tunknown-node\tnowhere is no terminal or chat you can message; from a canvas you message the terminals and chats on it, the agent that started you, an agent you started and any agent that sent you a message'
        );
        const plain = await fx.invoke('notify', { id: 'note-1', text: 'hi' });
        expect(plain.lines[0]).toBe('refused\tnot-an-agent\tnote-1 is a note node; only a terminal or a chat has an agent that could read a message');
        const self = await fx.invoke('notify', { id: 'term-1', text: 'hi' });
        expect(self.lines[0]).toBe('refused\tself-notify\tterm-1 is you; a node needs no message to itself');
        expect(fx.notified).toEqual([]);
    });

    test('a hidden agent takes a message from the agent that opened it, and is not there for any other', async () => {
        await fx.store.hiddenAgents.put({
            projectId: fx.projectId,
            openedBy: 'chat-1',
            node: { id: 'hidden-1', kind: 'chat', title: 'Review', x: 0, y: 0, w: 1, h: 1 }
        });
        await fx.lineage.put({ projectId: fx.projectId, nodeId: 'hidden-1', openedBy: 'chat-1', depth: 1, agent: true });

        const sent = await fx.invoke('notify', { id: 'hidden-1', text: 'the menus too' }, 'chat');
        expect(sent.lines).toEqual([`notified\thidden-1\twaiting\t${fx.knobs.delivery.detail}\tReview`]);
        expect((await fx.invoke('notify', { id: 'hidden-1', text: 'hi' })).lines[0]).toStartWith('refused\tunknown-node\t');
        expect(fx.notified).toEqual([{ projectId: fx.projectId, targetId: 'hidden-1', from: 'chat-1', fromTitle: 'Planner', text: 'the menus too' }]);
    });

    test('a chat that is a view of its own messages a node on a canvas, which may then answer it and could not start', async () => {
        const early = await fx.invoke('notify', { id: 'chat-1', text: 'look at the diff' });
        expect(early.lines).toEqual([
            'refused\tnot-on-your-canvas\tchat-1 is not on your canvas; from a canvas you message the terminals and chats on it, the agent that started you, an agent you started and any agent that sent you a message',
            'see\tnode_list view main\tlists the nodes of your canvas with their ids'
        ]);

        expect((await fx.invoke('notify', { id: 'term-1', text: 'the build is green' }, 'chat')).status).toBe(200);
        expect((await fx.invoke('notify', { id: 'chat-1', text: 'look at the diff' })).status).toBe(200);
        expect(fx.notified).toEqual([
            { projectId: fx.projectId, targetId: 'term-1', from: 'chat-1', fromTitle: 'Planner', text: 'the build is green' },
            { projectId: fx.projectId, targetId: 'chat-1', from: 'term-1', fromTitle: 'shell', text: 'look at the diff' }
        ]);
    });

    test('a node on a canvas starts nowhere else, not with # and not while agents may reach all open projects', async () => {
        await onBoard();
        fx.hashed['term-1'] = ['chat-1', 'chat-board'];

        for (const id of ['chat-1', 'chat-board']) {
            expect((await fx.invoke('notify', { id, text: 'hi' }, 'term', fx.reaching())).lines[0]).toStartWith('refused\tnot-on-your-canvas\t');
        }
        expect(fx.notified).toEqual([]);
    });

    test('an agent and the one it started message each other wherever they stand', async () => {
        await onBoard();
        await fx.lineage.put({ projectId: fx.projectId, nodeId: 'chat-board', openedBy: 'term-1', depth: 1, agent: true });
        await fx.lineage.put({ projectId: fx.projectId, nodeId: 'term-1', openedBy: 'chat-1', depth: 1, agent: true });

        expect((await fx.invoke('notify', { id: 'chat-board', text: 'hi' })).status).toBe(200);
        expect((await fx.invoke('notify', { id: 'chat-1', text: 'hi' })).status).toBe(200);
    });

    test("an empty chat an agent made is a person's to use, so nothing ties the two", async () => {
        await onBoard();
        await fx.lineage.put({ projectId: fx.projectId, nodeId: 'chat-board', openedBy: 'chat-1', depth: 0, agent: false });
        TOKENS['board'] = 'chat-board';

        try {
            expect((await fx.invoke('notify', { id: 'chat-1', text: 'hi' }, 'board')).lines[0]).toStartWith('refused\tnot-on-your-canvas\t');
        } finally {
            delete TOKENS['board'];
        }
    });

    test('a note on another canvas of the project is no agent, which no # would change', async () => {
        await onBoard();
        TOKENS['board'] = 'chat-board';

        try {
            expect((await fx.invoke('notify', { id: 'note-1', text: 'hi' }, 'board')).lines[0]).toStartWith('refused\tnot-an-agent\t');
        } finally {
            delete TOKENS['board'];
        }
    });

    test('an agent that stands on no canvas messages as the one that started it', async () => {
        const hidden = { id: 'hidden-1', kind: 'chat' as const, title: 'Design', x: 0, y: 0, w: 1, h: 1 };
        await onBoard();
        await fx.store.hiddenAgents.put({ projectId: fx.projectId, openedBy: 'term-1', node: hidden });
        await fx.lineage.put({ projectId: fx.projectId, nodeId: 'hidden-1', openedBy: 'term-1', depth: 1, agent: true });
        TOKENS['hidden'] = 'hidden-1';

        try {
            await fx.withDesignNode([]);
            expect((await fx.invoke('notify', { id: 'later-1', text: 'hi' }, 'hidden')).status).toBe(200);
            expect((await fx.invoke('notify', { id: 'chat-board', text: 'hi' }, 'hidden')).lines[0]).toStartWith('refused\tnot-on-your-canvas\t');
            // Whoever it wrote to answers it, though nobody else finds it.
            expect((await fx.invoke('notify', { id: 'hidden-1', text: 'thanks' }, 'later')).status).toBe(200);
            expect((await fx.invoke('notify', { id: 'hidden-1', text: 'hi' }, 'chat')).lines[0]).toStartWith('refused\tunknown-node\t');
        } finally {
            delete TOKENS['hidden'];
        }
    });
});

/* A chat on the second canvas of the project. */
async function onBoard(): Promise<void> {
    const current = await fx.store.read(fx.projectId);
    await fx.replaceContent({
        ...current,
        views: current.views.map((view) =>
            view.id === 'board' && view.kind === 'canvas' ? { ...view, nodes: [box('chat-board', 0, 0, { kind: 'chat', title: 'Tester' })] } : view
        )
    });
}

/* Takes the files of a project away, as a disk that is gone does, while the machine keeps it in its list. */
async function unreadable(projectId: string): Promise<void> {
    await rm(join(fx.store.index.folderOf(projectId)!, '.ruimte'), { recursive: true });
}

describe('two canvases of one main canvas', () => {
    let otherId: string;

    beforeEach(async () => {
        otherId = (await fx.openOther()).projectId;
        await onBoard();
        const other = await fx.store.read(otherId);
        await fx.store.mutate(otherId, () => ({
            content: {
                ...other,
                views: other.views.map((view) =>
                    view.id === 'work' && view.kind === 'canvas'
                        ? { ...view, nodes: [...view.nodes, box('chat-work', 0, 400, { kind: 'chat', title: 'Builder' })] }
                        : view
                )
            },
            result: null
        }));
        fx.mainCanvases = [
            {
                id: 'm-1',
                rev: 1,
                members: [
                    { projectId: fx.projectId, viewId: 'main', x: 0, y: 0 },
                    { projectId: fx.projectId, viewId: 'board', x: 900, y: 0 },
                    { projectId: otherId, viewId: 'work', x: 1800, y: 0 }
                ]
            }
        ];
        Object.assign(TOKENS, { board: 'chat-board', work: 'chat-work' });
    });

    afterEach(() => {
        delete TOKENS['board'];
        delete TOKENS['work'];
    });

    for (const [where, id, token] of [
        ['the same project', 'chat-board', 'board'],
        ['another project', 'chat-work', 'work']
    ] as const) {
        test(`an agent does not start with one of ${where} by itself, and hears what would let it`, async () => {
            const { lines } = await fx.invoke('notify', { id, text: 'hi' });
            expect(lines).toEqual([
                `refused\tnot-on-your-canvas\t${id} is on another canvas of your main canvas; you message it once a person points you at it with # in a message, or while agents on this machine may reach all open projects`,
                SETTING_LINE
            ]);
            expect((await fx.invoke('notify', { id: 'term-1', text: 'hi' }, token)).lines[0]).toStartWith('refused\tnot-on-your-canvas\t');
            expect(fx.notified).toEqual([]);
        });

        test(`a # opens a message to one of ${where}, which answers without one`, async () => {
            fx.hashed['term-1'] = [id];
            expect((await fx.invoke('notify', { id, text: 'hi' })).status).toBe(200);
            expect((await fx.invoke('notify', { id: 'term-1', text: 'hello' }, token)).status).toBe(200);
        });

        test(`the switch opens messages to one of ${where}, both ways`, async () => {
            expect((await fx.invoke('notify', { id, text: 'hi' }, 'term', fx.reaching())).status).toBe(200);
            expect((await fx.invoke('notify', { id: 'term-1', text: 'hello' }, token, fx.reaching())).status).toBe(200);
        });
    }

    test('a # and the switch still open nothing outside that main canvas', async () => {
        fx.hashed['term-1'] = ['chat-b', 'chat-1'];
        expect((await fx.invoke('notify', { id: 'chat-b', text: 'hi' }, 'term', fx.reaching())).lines[0]).toStartWith('refused\tunknown-node\t');
        expect((await fx.invoke('notify', { id: 'chat-1', text: 'hi' }, 'term', fx.reaching())).lines[0]).toStartWith('refused\tnot-on-your-canvas\t');
    });

    test('view_list names the agents of the other canvases while the switch is on, by id, title and canvas alone', async () => {
        const listed = async (host = fx.reaching(), token = 'term') =>
            (await fx.invoke('view_list', {}, token, host)).lines.filter((line) => line.startsWith('on_main_canvas\t'));

        expect(await listed()).toEqual(['on_main_canvas\tchat-board\tchat\tTester\tBoard', 'on_main_canvas\tchat-work\tchat\tBuilder\tWork']);
        // A chat of its own stands on no main canvas.
        expect(await listed(fx.reaching(), 'chat')).toEqual([]);
        fx.knobs.reachOpenProjects = false;
        expect(await listed()).toEqual([]);
    });

    test('view_list leaves out an agent that takes no message: on another machine, or in a project under Recent', async () => {
        const listed = async () =>
            (await fx.invoke('view_list', {}, 'term', fx.reaching())).lines
                .filter((line) => line.startsWith('on_main_canvas\t'))
                .map((line) => line.split('\t')[1]);

        fx.elsewhere.add('chat-board');
        expect(await listed()).toEqual(['chat-work']);
        await fx.store.closeProject(otherId, 'client-1');
        expect(await listed()).toEqual([]);
    });

    test('a member project that cannot be read hides neither the views nor the other agents', async () => {
        await unreadable(otherId);
        const { status, lines } = await fx.invoke('view_list', {}, 'term', fx.reaching());
        expect(status).toBe(200);
        expect(lines.filter((line) => line.startsWith('on_main_canvas\t'))).toEqual(['on_main_canvas\tchat-board\tchat\tTester\tBoard']);
    });

    describe('with agents on the main canvas itself', () => {
        beforeEach(async () => {
            const nodes = [box('chat-itself', 0, 0, { kind: 'chat', title: 'Lead' }), box('term-itself', 0, 400, { kind: 'terminal', title: 'Shell' })];
            const ground = await fx.openGround('m-1', nodes);
            fx.mainCanvases = fx.mainCanvases.map((mainCanvas) => ({ ...mainCanvas, ground }));
            TOKENS['itself'] = 'chat-itself';
        });

        afterEach(() => {
            delete TOKENS['itself'];
        });

        test('one there reaches every agent on the main canvas by itself, and each may answer', async () => {
            for (const id of ['term-itself', 'term-1', 'chat-board', 'chat-work']) {
                expect((await fx.invoke('notify', { id, text: 'hi' }, 'itself')).status).toBe(200);
            }

            expect((await fx.invoke('notify', { id: 'chat-itself', text: 'hello' })).status).toBe(200);
            expect((await fx.invoke('notify', { id: 'chat-itself', text: 'hello' }, 'work')).status).toBe(200);
        });

        test('one there starts with nobody outside it, a # and the switch included', async () => {
            fx.hashed['chat-itself'] = ['chat-1', 'chat-b', 'chat-kept'];

            for (const id of ['chat-1', 'chat-b']) {
                expect((await fx.invoke('notify', { id, text: 'hi' }, 'itself', fx.reaching())).lines[0]).toStartWith(
                    `refused\tunknown-node\t${id} is no terminal or chat you can message; from a main canvas itself you message `
                );
            }

            expect((await fx.invoke('notify', { id: 'chat-kept', text: 'hi' }, 'itself', fx.reaching())).lines[0]).toStartWith('refused\tnot-on-your-canvas\t');
        });

        test('one on a canvas starts with one there only after a # or with the switch', async () => {
            expect((await fx.invoke('notify', { id: 'chat-itself', text: 'hi' })).lines[0]).toStartWith(
                'refused\tnot-on-your-canvas\tchat-itself is on your main canvas itself; you message it once '
            );
            fx.hashed['term-1'] = ['chat-itself'];
            expect((await fx.invoke('notify', { id: 'chat-itself', text: 'hi' })).status).toBe(200);
            expect((await fx.invoke('notify', { id: 'term-itself', text: 'hi' }, 'term', fx.reaching())).status).toBe(200);
        });

        test('a chat of the project that keeps them reaches one only after a # or with the switch', async () => {
            TOKENS['kept-beside'] = 'chat-kept';

            try {
                expect((await fx.invoke('notify', { id: 'chat-itself', text: 'hi' }, 'kept-beside')).lines[0]).toStartWith('refused\tunknown-node\t');
                expect((await fx.invoke('notify', { id: 'term-itself', text: 'hi' }, 'kept-beside', fx.reaching())).status).toBe(200);
                fx.hashed['chat-kept'] = ['chat-itself'];
                expect((await fx.invoke('notify', { id: 'chat-itself', text: 'hi' }, 'kept-beside')).status).toBe(200);
            } finally {
                delete TOKENS['kept-beside'];
            }
        });

        test('view_list always names the agents of its canvases to one there, and those there to the others with the switch', async () => {
            const listed = async (token: string, host = fx.host()) =>
                (await fx.invoke('view_list', {}, token, host)).lines.filter((line) => line.startsWith('on_main_canvas\t')).map((line) => line.split('\t')[1]);

            expect(await listed('itself')).toEqual(['term-1', 'chat-board', 'chat-work']);
            expect(await listed('term')).toEqual([]);
            expect(await listed('term', fx.reaching())).toEqual(['chat-board', 'chat-work', 'chat-itself', 'term-itself']);
        });
    });
});

describe('reaching another open project', () => {
    let otherId: string;

    beforeEach(async () => {
        otherId = (await fx.openOther()).projectId;
    });

    test('a loose chat reaches a chat elsewhere while the switch is on, signed with its own project', async () => {
        const sent = await fx.invoke('notify', { id: 'chat-b', project: otherId, text: 'Your API changed' }, 'chat', fx.reaching());
        expect(sent.status).toBe(200);
        expect(fx.notified).toEqual([{ projectId: otherId, targetId: 'chat-b', from: 'chat-1', fromTitle: 'Planner in repo', text: 'Your API changed' }]);
        expect((await fx.invoke('notify', { id: 'chat-1', project: otherId, text: 'x' }, 'term', fx.reaching())).lines[0]).toStartWith(
            'refused\tunknown-node\t'
        );
        fx.knobs.reachOpenProjects = false;
        expect((await fx.invoke('notify', { id: 'chat-b', project: otherId, text: 'x' }, 'chat', fx.reaching())).lines).toEqual([
            `refused\tunknown-node\tchat-b is no terminal or chat of project ${otherId} you can message; you message one outside your project once a person points you at it with # in a message, or while agents on this machine may reach all open projects`,
            'see\tnode_list\tlists the nodes of a canvas with their ids',
            'see\tview_list\tlists the views of this project, a terminal or chat of its own among them',
            SETTING_LINE
        ]);
        expect(fx.notified).toHaveLength(1);
    });

    test('the receiver answers by the id alone, with the switch off, and that opens no other chat there', async () => {
        TOKENS['other'] = 'chat-b';

        try {
            expect((await fx.invoke('notify', { id: 'chat-1', text: 'hi' }, 'other')).lines[0]).toStartWith('refused\tunknown-node\t');
            await fx.wrote('chat-1', { id: 'chat-b', projectId: otherId });
            expect((await fx.invoke('notify', { id: 'chat-1', text: 'done' }, 'other')).status).toBe(200);
            expect((await fx.invoke('notify', { id: 'term-1', text: 'hi' }, 'other')).lines[0]).toStartWith('refused\tunknown-node\t');
        } finally {
            delete TOKENS['other'];
        }
    });

    test('a # with the switch off opens a message to that chat, and no read of it', async () => {
        fx.hashed['chat-1'] = ['chat-b'];
        fx.knobs.reachOpenProjects = false;
        const host = fx.reaching();

        expect((await fx.invoke('notify', { id: 'chat-b', text: 'hi' }, 'chat', host)).status).toBe(200);
        expect((await fx.invoke('context_read', { id: 'chat-b', project: otherId }, 'chat', host)).lines[0]).toStartWith('refused\tprojects-not-reachable\t');
        expect((await fx.invoke('view_list', { project: otherId }, 'chat', host)).lines[0]).toStartWith('refused\tprojects-not-reachable\t');
    });

    /* A second project that holds the chat of the other one too, as another checkout of its repository would. */
    async function openCopy(): Promise<string> {
        const folder = join(fx.root, 'copy');
        await mkdir(folder);
        const { summary, document } = await fx.store.openProject({ folder });
        await fx.store.save(summary.projectId, document.rev, {
            name: 'copy',
            color: '#654321',
            views: [{ kind: 'chat', id: 'chat-b', name: 'Their chat', node: {} }]
        });
        fx.store.release(summary.projectId);

        return summary.projectId;
    }

    test('an id two other projects hold needs project, which then picks one', async () => {
        const copyId = await openCopy();
        const vague = await fx.invoke('notify', { id: 'chat-b', text: 'hi' }, 'chat', fx.reaching());
        expect(vague.lines[0]).toStartWith('refused\tproject-required\t');
        expect(vague.lines.slice(1).sort()).toEqual([`project\t${otherId}\tother`, `project\t${copyId}\tcopy`].sort());

        await fx.invoke('notify', { id: 'chat-b', project: otherId, text: 'hi' }, 'chat', fx.reaching());
        expect(fx.notified.map(({ projectId }) => projectId)).toEqual([otherId]);
    });

    test('a copy that cannot be read does not stop a message to the one that can', async () => {
        const copyId = await openCopy();
        await unreadable(otherId);
        expect((await fx.invoke('notify', { id: 'chat-b', text: 'hi' }, 'chat', fx.reaching())).status).toBe(200);
        expect(fx.notified.map(({ projectId }) => projectId)).toEqual([copyId]);
    });

    test('an answer goes to the open copy, and to one under Recent only when that is all there is', async () => {
        const copyId = await openCopy();
        await fx.wrote('chat-b', { id: 'chat-1', projectId: fx.projectId });
        await fx.store.closeProject(otherId, 'client-1');
        expect((await fx.invoke('notify', { id: 'chat-b', text: 'done' }, 'chat')).status).toBe(200);
        await fx.store.closeProject(copyId, 'client-1');
        expect((await fx.invoke('notify', { id: 'chat-b', text: 'done' }, 'chat')).lines[0]).toStartWith('refused\tproject-required\t');
        expect(fx.notified.map(({ projectId }) => projectId)).toEqual([copyId]);
    });

    test('with none that can be read, only an agent that may message it hears that it is there', async () => {
        await unreadable(otherId);
        expect((await fx.invoke('notify', { id: 'chat-b', text: 'hi' }, 'chat')).lines[0]).toStartWith('refused\tunknown-node\t');
        fx.hashed['chat-1'] = ['chat-b'];
        expect((await fx.invoke('notify', { id: 'chat-b', text: 'hi' }, 'chat')).lines[0]).toStartWith('refused\tproject-unreadable\t');
    });

    test('with the switch off, what stands elsewhere answers as what is nowhere, by id and by project', async () => {
        fx.knobs.reachOpenProjects = false;
        const answer = async (id: string, project?: string, token = 'chat') => {
            const { lines } = await fx.invoke('notify', { id, text: 'hi', ...(project === undefined ? {} : { project }) }, token, fx.reaching());

            return lines.map((line) => line.replaceAll(id, '<id>').replaceAll(project ?? '<none>', '<project>'));
        };

        for (const token of ['chat', 'term']) {
            // A chat, a note and an id that is nowhere.
            const nowhere = await answer('nowhere', undefined, token);
            expect(await answer('chat-b', undefined, token)).toEqual(nowhere);
            expect(await answer('note-b', undefined, token)).toEqual(nowhere);

            const unknown = await answer('nowhere', 'no-project', token);
            expect(unknown[0]).toStartWith('refused\tunknown-node\t');
            expect(await answer('chat-b', otherId, token)).toEqual(unknown);
        }
    });

    test('a project under Recent takes an answer and no new message', async () => {
        await fx.store.closeProject(otherId, 'client-1');
        expect((await fx.invoke('notify', { id: 'chat-b', text: 'hi' }, 'chat', fx.reaching())).lines[0]).toStartWith('refused\tproject-not-open\t');
        await fx.wrote('chat-b', { id: 'chat-1', projectId: fx.projectId });
        expect((await fx.invoke('notify', { id: 'chat-b', text: 'hi' }, 'chat', fx.reaching())).status).toBe(200);
    });
});

describe('the chats without a project', () => {
    let chatsId: string;

    beforeEach(async () => {
        await mkdir(fx.store.scratchFolder, { recursive: true });
        const { summary, document } = await fx.store.openProject({ folder: fx.store.scratchFolder });
        chatsId = summary.projectId;
        await fx.store.save(chatsId, document.rev, {
            name: 'Chats',
            color: '#654321',
            views: ['loose-1', 'loose-2'].map((id) => ({ kind: 'chat', id, name: id, node: {} }))
        });
        TOKENS['loose'] = 'loose-1';
    });

    afterEach(() => {
        delete TOKENS['loose'];
    });

    test('message each other, and a chat of a project only with # or the switch', async () => {
        fx.knobs.reachOpenProjects = false;
        expect((await fx.invoke('notify', { id: 'loose-2', text: 'hi' }, 'loose', fx.reaching())).status).toBe(200);
        expect((await fx.invoke('notify', { id: 'chat-1', text: 'hi' }, 'loose', fx.reaching())).lines[0]).toStartWith('refused\tunknown-node\t');
        fx.hashed['loose-1'] = ['chat-1'];
        expect((await fx.invoke('notify', { id: 'chat-1', text: 'hi' }, 'loose', fx.reaching())).status).toBe(200);
        fx.hashed['loose-1'] = [];
        fx.knobs.reachOpenProjects = true;
        expect((await fx.invoke('notify', { id: 'term-1', text: 'hi' }, 'loose', fx.reaching())).status).toBe(200);
        // A chat on a canvas answers it there.
        expect(await fx.invoke('notify', { id: 'loose-1', text: 'done' })).toMatchObject({ status: 200 });
    });

    test('are reached from a project the same way, while no tool reads them', async () => {
        expect((await fx.invoke('notify', { id: 'loose-1', text: 'hi' }, 'chat')).lines[0]).toStartWith('refused\tunknown-node\t');
        expect((await fx.invoke('notify', { id: 'loose-1', project: chatsId, text: 'hi' }, 'chat', fx.reaching())).status).toBe(200);
        expect((await fx.invoke('context_read', { id: 'loose-1', project: chatsId }, 'chat', fx.reaching())).lines[0]).toStartWith(
            'refused\tproject-not-open\t'
        );
    });
});
