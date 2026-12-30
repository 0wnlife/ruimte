import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ManualClock } from '@adecore/agents/testing';
import type { ChatItem, ProjectContent, Routine } from '@ruimte/contracts';
import type { OutboxWork } from '../outbox/outbox.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { turnOver } from '../testing/settle.ts';
import { bootTestDaemon, releasedProject, stopAll, type TestDaemon } from '../testing/test-daemon.ts';

const CONTENT = {
    name: 'Shop',
    color: '#123456',
    views: [{ kind: 'canvas', id: 'main', name: 'Canvas', nodes: [], texts: [], edges: [], layouts: [] }]
} as ProjectContent;
const AGENT: Routine = {
    id: 'nightly',
    kind: 'agent',
    title: 'Nightly',
    prompt: 'Look around.',
    provider: 'claude',
    mode: 'supervised',
    perRun: 'continue',
    schedule: { kind: 'weekly', days: [1], time: '09:00' },
    outputKey: 'nightly'
};
const CHILD = 'child-1';

/* A chat as far as a turn in it asks: whether its CLI lives, what is in its thread and what it was asked to do. */
interface StandIn {
    pid: number | null;
    asked: string[];
    notes: string[];
    items: ChatItem[];
    info: Record<string, unknown> & { activeTurnId: string | null };
}

let root: string;
let store: ProjectStore;
let projectId: string;
let daemon: TestDaemon;
let environment: { mockReturnValue(environment: string | null): unknown };
let chats: Map<string, StandIn>;
let run: string;

function standIn(id: string): StandIn {
    const chat: StandIn = {
        pid: null,
        asked: [],
        notes: [],
        items: [],
        info: { provider: 'claude', status: 'idle', activeTurnId: null, usage: { turns: 1 } }
    };
    chats.set(id, chat);

    return chat;
}

function turnAt(createdAt: number, origin?: 'agent'): ChatItem {
    return { kind: 'turn', id: `turn-${createdAt}`, state: 'done', createdAt, ...(origin === undefined ? {} : { origin }) } as ChatItem;
}

beforeEach(async () => {
    let home: string;
    ({ root, home, store, projectId } = await releasedProject('ruimte-unattended-', CONTENT));
    daemon = await bootTestDaemon({ home, store, clock: new ManualClock() });
    environment = spyOn(daemon.bundles.environments.environments, 'environmentOf').mockReturnValue('docker/box');
    chats = new Map();
    const get = daemon.chats.get.bind(daemon.chats);
    spyOn(daemon.chats, 'get').mockImplementation((id) => {
        const chat = chats.get(id);

        return chat === undefined
            ? get(id)
            : ({
                  pid: chat.pid,
                  running: chat.pid !== null,
                  info: chat.info,
                  isRelocating: false,
                  thread: { list: () => chat.items },
                  wake: ({ label }: { label: string }) => chat.asked.push(`wake ${label}`),
                  send: (text: string) => (chat.asked.push(`send ${text}`), { turnId: 'turn-1' }),
                  lapseResume: () => undefined,
                  owesRestartWake: () => true,
                  addNote: (_level: string, text: string) => chat.notes.push(text)
              } as unknown as ReturnType<typeof get>);
    });
    spyOn(daemon.chats, 'save').mockImplementation(async () => undefined);
    spyOn(daemon.chats, 'syncTaskRow').mockImplementation(() => undefined);
    spyOn(daemon.chats, 'abandonRun').mockImplementation((id, _turnId, reason) => void chats.get(id)?.asked.push(`abandon ${reason}`));
    spyOn(daemon.chats, 'resumeRun').mockImplementation(async (id) => void chats.get(id)?.asked.push('resume'));
    spyOn(daemon.chats, 'takeUpAfterLimit').mockImplementation(async (id) => void chats.get(id)?.asked.push('take up'));
    spyOn(daemon.chats, 'restart').mockImplementation(async (id) => {
        chats.get(id)!.asked.push('end');
        chats.get(id)!.pid = null;
    });
    const created = Promise.withResolvers<string>();
    spyOn(daemon.chats, 'create').mockImplementation((async ({ chatId }: { chatId: string }) => created.resolve(chatId)) as never);
    const { routines } = daemon.bundles.routines;
    await routines.save(projectId, 0, AGENT, false);
    await routines.runNow(projectId, AGENT.id);
    run = await created.promise;
    standIn(run);
    await daemon.link.worker.settled();
});

afterEach(() => stopAll([daemon], store, root));

const latest = async () => (await daemon.bundles.routines.routines.get(projectId, AGENT.id)).routine.runs[0]!;

/* An agent `openedBy` made, with a task of it. */
async function delegate(id: string, openedBy: string): Promise<StandIn> {
    const { stores } = daemon.bundles;
    await stores.lineage.put({ projectId, nodeId: id, openedBy, depth: 1, agent: true });
    await store.hiddenAgents.put({ projectId, openedBy, node: { id, kind: 'chat', title: id, x: 0, y: 0, w: 480, h: 560 } });
    await stores.tasks.open({ projectId, parentId: openedBy, childId: id, title: `Task of ${id}`, prompt: 'Look.' }, 1);

    return standIn(id);
}

async function owe(target: string, work: OutboxWork): Promise<void> {
    await daemon.link.enqueue(projectId, target, work);
    await daemon.link.worker.settled();
    await turnOver();
    await daemon.link.worker.settled();
}

async function settleTaskOf(childId: string): Promise<void> {
    await daemon.bundles.work.tasks.coordinator.done(childId, 'Found it');
    await daemon.link.worker.settled();
}

const ELSEWHERE = expect.stringContaining('somewhere else');
const TURN = { turnId: 'turn-1' };

describe('a turn nobody sends in the chat of a routine that was approved inside', () => {
    const owed: Array<[string, () => Promise<void>, string]> = [
        [
            'a task that settled',
            async () => {
                await delegate(CHILD, run);
                await settleTaskOf(CHILD);
            },
            `wake Task of ${CHILD}`
        ],
        [
            'a message',
            async () => {
                await daemon.bundles.stores.notices.put({ targetId: run, projectId, from: 'chat-2', text: 'Hello', title: 'Chat' } as never);
                await owe(run, { kind: 'deliver-message', payload: { from: 'chat-2' } });
            },
            'wake '
        ],
        ['an answer on a card', () => owe(run, { kind: 'deliver-answer', payload: { text: 'Yes', label: 'Card' } }), 'wake Card'],
        ['lost background work', () => owe(run, { kind: 'deliver-lost-work', payload: { noteId: 'note-1' } }), 'wake Machine restarted'],
        ['an interrupted turn', () => owe(run, { kind: 'resume-run', payload: { ...TURN, attempt: 1 } }), 'resume'],
        ['a limited turn', () => owe(run, { kind: 'resume-limit', payload: TURN }), 'take up']
    ];

    test.each(owed)('opens for %s while the project is where the routine was approved', async (_name, happen, asked) => {
        await happen();
        expect(chats.get(run)!.asked).toEqual([expect.stringContaining(asked)]);
        expect(chats.get(run)!.notes).toEqual([]);
        expect((await latest()).state).not.toBe('failed');
    });

    test.each(owed)('is dropped for %s once the project moved, and the run fails with the reason', async (name, happen) => {
        environment.mockReturnValue(null);
        await happen();
        expect(chats.get(run)!.asked).toEqual(name === 'an interrupted turn' ? [expect.stringContaining('abandon')] : []);
        expect(await latest()).toMatchObject({ state: 'failed', error: ELSEWHERE });
        expect(daemon.bundles.stores.outbox.ofTarget(run)).toEqual([]);
        expect(daemon.bundles.stores.tasks.pendingWake(run)).toEqual([]);
        expect(chats.get(run)!.notes).toEqual(name === 'an interrupted turn' ? [] : [ELSEWHERE]);
    });

    test('takes a run noted as done back once what its child found can no longer reach it', async () => {
        await delegate(CHILD, run);
        const { routines } = daemon.bundles.routines;
        await routines.observe(run, daemon.chats.get(run)!.info);
        expect((await latest()).state).toBe('done');
        await daemon.link.worker.settled();
        environment.mockReturnValue(null);
        await owe(run, { kind: 'deliver-answer', payload: { text: 'Yes', label: 'Card' } });
        expect((await latest()).state).toBe('done');
        await settleTaskOf(CHILD);
        expect(await latest()).toMatchObject({ state: 'failed', error: ELSEWHERE });
    });

    test('waits for the turn its CLI is still in where it was approved', async () => {
        const chat = chats.get(run)!;
        spyOn(daemon.bundles.environments.environments, 'environmentOfAgent').mockReturnValue('docker/box');
        chat.pid = 42;
        chat.info.activeTurnId = 'turn-1';
        environment.mockReturnValue(null);
        await owe(run, { kind: 'deliver-answer', payload: { text: 'Yes', label: 'Card' } });
        expect((await latest()).state).not.toBe('failed');

        chat.info.activeTurnId = null;
        daemon.link.worker.wake(run);
        await turnOver();
        await daemon.link.worker.settled();
        expect(await latest()).toMatchObject({ state: 'failed', error: ELSEWHERE });
        expect(chat.asked).toEqual(['end']);
    });

    test('takes up a turn a person began after the run failed, wherever the project is', async () => {
        environment.mockReturnValue(null);
        await owe(run, { kind: 'resume-run', payload: { ...TURN, attempt: 1 } });
        const chat = chats.get(run)!;
        const { endedAt } = await latest();
        chat.asked = [];
        chat.items = [turnAt(1), turnAt(endedAt! + 1)];
        await owe(run, { kind: 'resume-run', payload: { ...TURN, attempt: 1 } });
        await owe(run, { kind: 'resume-limit', payload: TURN });
        expect(chat.asked).toEqual(['resume', 'take up']);
    });
});

describe('the agents a routine approved inside opened', () => {
    test.each([
        ['limited', { kind: 'resume-limit', payload: TURN }, 'take up'],
        ['interrupted', { kind: 'resume-run', payload: { ...TURN, attempt: 1 } }, 'resume']
    ] as const)('takes an %s one up only where the routine was approved, else its task and the run fail', async (_name, work, asked) => {
        const child = await delegate(CHILD, run);
        await owe(CHILD, work);
        expect(child.asked).toEqual([asked]);

        child.asked = [];
        environment.mockReturnValue(null);
        await owe(CHILD, work);
        expect(child.asked).not.toContain(asked);
        expect(daemon.bundles.stores.tasks.ofParent(run)).toMatchObject([{ status: 'failed', result: { text: ELSEWHERE } }]);
        expect(chats.get(run)!.asked).toEqual([]);
        expect(await latest()).toMatchObject({ state: 'failed', error: ELSEWHERE });
    });

    test('gives a running one no task, and fails that task', async () => {
        const child = await delegate(CHILD, run);
        const [task] = daemon.bundles.stores.tasks.ofParent(run);
        environment.mockReturnValue(null);
        await owe(CHILD, { kind: 'give-task', payload: { taskId: task!.id } });
        expect(child.asked).toEqual([]);
        expect(daemon.bundles.stores.tasks.get(task!.id)).toMatchObject({ status: 'failed', result: { text: ELSEWHERE } });
    });

    test('goes up a line of agents to the run', async () => {
        await delegate(CHILD, run);
        await delegate('grandchild-1', CHILD);
        environment.mockReturnValue(null);
        await owe('grandchild-1', { kind: 'resume-limit', payload: TURN });
        expect(daemon.bundles.stores.tasks.all().map((task) => task.status)).toEqual(['failed', 'failed']);
        expect(await latest()).toMatchObject({ state: 'failed', error: ELSEWHERE });
    });

    test('sends no first prompt to one that opens after the project moved', async () => {
        const child = await delegate(CHILD, run);
        const open = async () => {
            await daemon.bundles.stores.prompts.put(projectId, CHILD, 'Look.', {});
            await daemon.bundles.agents.chatManager.sendFirstPrompt(CHILD);
        };
        await open();
        expect(child.asked).toEqual(['send Look.']);
        environment.mockReturnValue(null);
        await open();
        expect(child.asked).toEqual(['send Look.']);
        expect(child.notes).toEqual([ELSEWHERE]);
        expect(daemon.bundles.stores.tasks.ofParent(run)).toMatchObject([{ status: 'failed', result: { text: ELSEWHERE } }]);
    });
});

test('takes no message of an extension for a run whose project moved', async () => {
    const send = spyOn(daemon.chats, 'send').mockResolvedValue({ queued: false, turnId: 'turn-2' } as never);
    const { host } = daemon.bundles.extensions as unknown as { host: { options: { asks(): Record<string, (...args: string[]) => Promise<unknown>> } } };
    await host.options.asks()['chats.send']!(run, 'Hello');
    expect(send).toHaveBeenCalledTimes(1);
    environment.mockReturnValue(null);
    await expect(host.options.asks()['chats.send']!(run, 'Hello')).rejects.toMatchObject({ code: 'refused', message: ELSEWHERE });
    expect(send).toHaveBeenCalledTimes(1);
});

test('refuses to handle a kind that opens turns without the look', () => {
    expect(() => daemon.link.worker.handle('deliver-answer', async () => undefined)).toThrow('handleTurn');
});

test('looks nothing up for a chat no routine is behind, wherever its project moves', async () => {
    const chat = standIn('chat-1');
    const { routines } = daemon.bundles.routines;
    const look = spyOn(routines, 'lookAtPlace');
    environment.mockReturnValue(null);
    await owe('chat-1', { kind: 'deliver-answer', payload: { text: 'Yes', label: 'Card' } });
    expect(chat.asked).toEqual(['wake Card']);
    expect(look).not.toHaveBeenCalled();
});
