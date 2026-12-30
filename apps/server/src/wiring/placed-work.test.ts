import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ManualClock } from '@adecore/agents/testing';
import type { LaunchConfigEntry, ProjectContent, Routine } from '@ruimte/contracts';
import { projectKey } from '../disk/place-key.ts';
import { loginCommandArgs } from '../environments/boot.ts';
import { MACHINE_NETWORK } from '../environments/preparer.ts';
import type { RunAfterSettleEntry } from '../outbox/outbox.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { turnOver } from '../testing/settle.ts';
import { bootTestDaemon, releasedProject, stopAll, type TestDaemon } from '../testing/test-daemon.ts';

const CONTENT = {
    name: 'Shop',
    color: '#123456',
    views: [{ kind: 'canvas', id: 'main', name: 'Canvas', nodes: [], texts: [], edges: [], layouts: [] }]
} as ProjectContent;
const serve: LaunchConfigEntry = {
    id: 'serve',
    name: 'Serve',
    kind: 'service',
    command: 'bun run dev',
    url: 'http://localhost:5173',
    autostart: true,
    shared: false
};
const nightly: Routine = {
    id: 'nightly',
    kind: 'command',
    title: 'Nightly',
    command: 'bun run test',
    schedule: { kind: 'weekly', days: [1], time: '09:00' },
    outputKey: 'nightly'
};

let root: string;
let store: ProjectStore;
let projectId: string;
let daemon: TestDaemon;
let clock: ManualClock;

beforeEach(async () => {
    let home: string;
    ({ root, home, store, projectId } = await releasedProject('ruimte-wire-launches-', CONTENT));
    clock = new ManualClock();
    daemon = await bootTestDaemon({ home, store, clock });
    await daemon.bundles.launches.store.save(projectId, 0, [serve]);
});

afterEach(() => stopAll([daemon], store, root));

/* Resolves with the state once the launch has it. */
function reached(state: string): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();

    daemon.bundles.launches.runner.subscribe(`waits-for-${state}`, (event) => {
        if (event.event === 'launch.status' && event.payload.state === state) {
            resolve();
        }
    });

    return promise;
}

test('starts what a project starts with once its environment is ready, and asks for the service in there', async () => {
    const { environments } = daemon.bundles.environments;
    const { runner } = daemon.bundles.launches;
    const surroundings = spyOn(environments, 'surroundingsOf').mockResolvedValue({ kind: 'not-ready', reason: 'Box is not ready' });
    const connects = spyOn({ connects: async (_host: string, _port: number, _timeoutMs: number) => true }, 'connects');
    const environment = spyOn(environments, 'environmentOf').mockReturnValue('docker/box');
    const placed = spyOn(environments, 'placeTerminal').mockResolvedValue({ kind: 'machine' });
    spyOn(environments.work, 'reachOf').mockReturnValue({ connects });
    await daemon.bundles.launches.store.approveTogether(projectId, (all) => all);
    await runner.opened(projectId);
    expect(daemon.adapter.spawned).toHaveLength(0);

    const running = reached('running');
    surroundings.mockResolvedValue({ kind: 'inside', network: 'net:[42]', home: '/home/dev' });
    environments.ready.set(projectKey(projectId), true);
    await running;

    expect(daemon.adapter.spawned).toHaveLength(1);
    expect(placed.mock.calls.map(([start]) => start.onlyIn)).toEqual(['docker/box']);
    expect(connects.mock.calls.map(([host, port]) => [host, port])).toEqual([
        ['127.0.0.1', 5173],
        ['::1', 5173]
    ]);

    // In another environment the same launch is one nobody approved, which the clients hear at once.
    const approved: string[][] = [];
    daemon.bundles.launches.store.subscribe('hears-approvals', (event) => {
        if (event.event === 'launches.changed') {
            approved.push(event.payload.document.approved);
        }
    });
    environment.mockReturnValue('docker/other');
    environments.work.moved(projectKey(projectId));
    expect(approved).toEqual([[]]);
    expect(await runner.restart(projectId, 'serve', { actor: 'agent' })).toMatchObject({ outcome: 'held' });
    expect(daemon.adapter.spawned).toHaveLength(1);
});

test('starts it on this machine once the project is bound to nothing again', async () => {
    const { environments } = daemon.bundles.environments;
    const surroundings = spyOn(environments, 'surroundingsOf').mockResolvedValue({ kind: 'not-ready', reason: 'Box is not ready' });
    await daemon.bundles.launches.runner.opened(projectId);
    const starting = reached('starting');

    surroundings.mockRestore();
    environments.work.moved(projectKey(projectId));
    await starting;

    expect(daemon.adapter.spawned).toHaveLength(1);
});

test('runs the command of a routine where its project runs, one that a person made ready by hand too', async () => {
    const { environments } = daemon.bundles.environments;
    const { routines } = daemon.bundles.routines;
    const folder = store.index.folderOf(projectId)!;
    const ran = Promise.withResolvers<readonly string[]>();
    const fs = new FakeProjectFs({
        spawn: (argv) => {
            ran.resolve(argv);

            return { code: 0, stdout: new Uint8Array(), stderr: '' };
        }
    }).seed({ [`${folder}/a.ts`]: '' });
    const asked = Promise.withResolvers<void>();
    spyOn(environments, 'surroundingsOf').mockImplementation(async () => {
        asked.resolve();

        return { kind: 'inside', network: 'net:[42]', home: '/home/dev' };
    });
    spyOn(environments.work, 'of').mockImplementation(async () => {
        await asked.promise;

        return { kind: 'ready', fs };
    });
    await routines.save(projectId, 0, nightly, false);

    expect(await routines.runNow(projectId, 'nightly')).toMatchObject({ outcome: 'started' });
    expect(await ran.promise).toEqual(loginCommandArgs('bun run test'));

    // Its output is still written down, which the folder of the test has to outlive.
    while ((await routines.get(projectId, 'nightly')).routine.runs.some((run) => run.state === 'running')) {
        await turnOver();
    }
});

test('runs no command of a routine whose project left the environment it was approved in while that got ready', async () => {
    const { environments } = daemon.bundles.environments;
    const { routines } = daemon.bundles.routines;
    const environment = spyOn(environments, 'environmentOf').mockReturnValue('docker/box');
    const ran: string[][] = [];
    const fs = new FakeProjectFs({ spawn: (argv) => (ran.push([...argv]), { code: 0, stdout: new Uint8Array(), stderr: '' }) });
    spyOn(environments, 'readyWorkOf').mockImplementation(async () => {
        environment.mockReturnValue(null);

        return { kind: 'ready', surroundings: { kind: 'machine', network: MACHINE_NETWORK }, fs };
    });
    await routines.save(projectId, 0, nightly, false);
    expect((await routines.get(projectId, 'nightly')).routine.next).not.toBeNull();

    expect(await routines.runNow(projectId, 'nightly')).toMatchObject({ outcome: 'started' });
    while ((await routines.get(projectId, 'nightly')).routine.runs.some((run) => run.state === 'running')) {
        await turnOver();
    }
    expect((await routines.get(projectId, 'nightly')).routine.runs).toMatchObject([{ state: 'failed', error: expect.stringContaining('somewhere else') }]);
    expect(ran).toEqual([]);

    // The news of the move takes what it was owed.
    const owed = () => daemon.bundles.stores.outbox.ofKind('routine-run');
    expect(owed()).toHaveLength(1);
    environments.work.moved(projectKey(projectId));
    while (owed().length > 0) {
        await turnOver();
    }
});

test('starts no agent of a routine whose project moved while the start was owed, and says why with the routine', async () => {
    const { environments } = daemon.bundles.environments;
    const { routines } = daemon.bundles.routines;
    const environment = spyOn(environments, 'environmentOf').mockReturnValue('docker/box');
    const { command: _command, ...rest } = nightly as Extract<Routine, { kind: 'command' }>;
    await routines.save(projectId, 0, { ...rest, kind: 'agent', prompt: 'Look around.', provider: 'claude', mode: 'supervised', perRun: 'new' }, false);
    const { link } = daemon;
    const enqueue = link.enqueue.bind(link);
    const owed = spyOn(link, 'enqueue');
    const create = spyOn(daemon.chats, 'create');
    /* Runs the routine, whose project is in `place` once the start is owed. */
    const run = async (place: string | null) => {
        owed.mockImplementation((project, target, work, notBefore) => {
            if (work.kind === 'start-agent') {
                environment.mockReturnValue(place);
            }

            return enqueue(project, target, work, notBefore);
        });
        await routines.runNow(projectId, 'nightly');
        const latest = async () => (await routines.get(projectId, 'nightly')).routine.runs[0]!;
        while ((await latest()).state !== 'failed' && create.mock.calls.length === 0) {
            await turnOver();
        }

        return await latest();
    };

    expect(await run(null)).toMatchObject({ state: 'failed', error: expect.stringContaining('somewhere else') });
    expect(create).not.toHaveBeenCalled();
    environment.mockReturnValue('docker/box');
    create.mockRejectedValue(new Error('no CLI in this test'));
    await run('docker/box');
    expect(create).toHaveBeenCalledTimes(1);
});

describe('the chat of a routine that was approved inside', () => {
    const agent: Routine = {
        id: 'nightly',
        kind: 'agent',
        title: 'Nightly',
        prompt: 'Look around.',
        provider: 'claude',
        mode: 'supervised',
        perRun: 'continue',
        schedule: nightly.schedule,
        outputKey: 'nightly'
    };
    let environment: { mockReturnValue(environment: string | null): unknown };
    // The chat of the run, as far as a turn in it asks: whether its CLI lives, and what it was asked to do.
    let chat: { id: string; pid: number | null; asked: string[] };

    beforeEach(async () => {
        const { environments } = daemon.bundles.environments;
        const { routines } = daemon.bundles.routines;
        environment = spyOn(environments, 'environmentOf').mockReturnValue('docker/box');
        chat = { id: '', pid: null, asked: [] };
        const session = {
            get pid() {
                return chat.pid;
            },
            info: { provider: 'claude', status: 'idle', activeTurnId: null, usage: { turns: 1 } },
            isRelocating: false,
            wake: () => {
                session.info.usage.turns += 1;

                return chat.asked.push('wake');
            },
            lapseResume: () => chat.asked.push('lapse'),
            addNote: () => undefined,
            thread: { list: () => [] }
        };
        const get = daemon.chats.get.bind(daemon.chats);
        spyOn(daemon.chats, 'get').mockImplementation((id) => (id === chat.id ? (session as unknown as ReturnType<typeof get>) : get(id)));
        spyOn(daemon.chats, 'configure').mockImplementation((() => undefined) as never);
        spyOn(daemon.chats, 'restart').mockImplementation(async () => {
            chat.asked.push('end');
            chat.pid = null;
        });
        spyOn(daemon.chats, 'resumeRun').mockImplementation(async () => void chat.asked.push('resume'));
        spyOn(daemon.chats, 'takeUpAfterLimit').mockImplementation(async () => void chat.asked.push('take up'));
        const created = Promise.withResolvers<string>();
        spyOn(daemon.chats, 'create').mockImplementation((async ({ chatId }: { chatId: string }) => created.resolve(chatId)) as never);
        await routines.save(projectId, 0, agent, false);
        await routines.runNow(projectId, 'nightly');
        chat.id = await created.promise;
        await daemon.link.worker.settled();
        chat.asked = [];
    });

    const latest = async () => (await daemon.bundles.routines.routines.get(projectId, 'nightly')).routine.runs[0]!;
    const finish = () => daemon.bundles.routines.routines.observe(chat.id, daemon.chats.get(chat.id)!.info);

    test('goes on in a CLI of that environment, after one left idle on the machine ended', async () => {
        const { routines } = daemon.bundles.routines;
        const runsIn = spyOn(daemon.bundles.environments.environments, 'environmentOfAgent').mockReturnValue(null);
        await finish();
        await daemon.link.worker.settled();
        chat.asked = [];
        chat.pid = 42;
        expect(await routines.runNow(projectId, 'nightly')).toMatchObject({ outcome: 'started' });
        expect(chat.asked).toEqual(['end', 'wake']);

        await finish();
        await daemon.link.worker.settled();
        chat.asked = [];
        chat.pid = 43;
        runsIn.mockReturnValue('docker/box');
        await routines.runNow(projectId, 'nightly');
        expect(chat.asked).toEqual(['wake']);
    });

    test('goes on nowhere once its project moved while the chat was read', async () => {
        const { routines } = daemon.bundles.routines;
        await finish();
        await daemon.link.worker.settled();
        chat.asked = [];
        spyOn(daemon.chats, 'configure').mockImplementation((() => {
            environment.mockReturnValue(null);
        }) as never);
        await routines.runNow(projectId, 'nightly');
        environment.mockReturnValue('docker/box');
        expect(await latest()).toMatchObject({ state: 'failed', error: expect.stringContaining('somewhere else') });
        expect(chat.asked).toEqual([]);
    });

    test.each([
        ['interrupted', { kind: 'resume-run', payload: { turnId: 'turn-1', attempt: 1 } }, 'resume', ['lapse']],
        ['limited', { kind: 'resume-limit', payload: { turnId: 'turn-1' } }, 'take up', ['lapse', 'end']]
    ] as const)('takes an %s run up only while the project is where the routine was approved', async (_name, work, takenUp, after) => {
        await daemon.link.enqueue(projectId, chat.id, work);
        await daemon.link.worker.settled();
        expect(chat.asked).toEqual([takenUp]);

        chat.asked = [];
        chat.pid = takenUp === 'take up' ? 42 : null;
        environment.mockReturnValue(null);
        await daemon.link.enqueue(projectId, chat.id, work);
        while ((await latest()).state !== 'failed') {
            await daemon.link.worker.settled();
            clock.advance(60_000);
            await turnOver();
        }
        while (chat.asked.length < after.length) {
            await turnOver();
        }
        expect(await latest()).toMatchObject({ state: 'failed', error: expect.stringContaining('somewhere else') });
        expect(chat.asked).toEqual([...after]);
    });
});

test("types a terminal's command only in the place a person's save approved it for", async () => {
    const { environments } = daemon.bundles.environments;
    const { sessions } = daemon.bundles.agents;
    const folder = store.index.folderOf(projectId)!;
    const environment = spyOn(environments, 'environmentOf').mockReturnValue('docker/box');
    const placed = spyOn(environments, 'placeTerminal').mockResolvedValue({ kind: 'machine' });
    const saved = async (id: string, command: string) => {
        const { document } = await store.openProject({ folder });
        const [main] = document.views;
        const node = { id, kind: 'terminal', title: id, x: 0, y: 0, w: 480, h: 320, command };
        await store.save(projectId, document.rev, {
            ...CONTENT,
            views: [{ ...main, nodes: [...(main as { nodes: unknown[] }).nodes, node] }]
        } as unknown as ProjectContent);
        await daemon.links.personSaved({ projectId, folder }, document.views, (await store.openProject({ folder })).document.views);
    };
    const start = async (sessionId: string, command: string) => {
        const { heldCommand } = await sessions.create({ sessionId, projectId, cols: 80, rows: 24, cwd: folder, command });
        await sessions.kill(sessionId);

        return heldCommand;
    };
    await saved('inside', 'bun dev');
    environment.mockReturnValue(null);
    await saved('here', 'bun test');

    expect(await start('inside', 'bun dev')).toBe('bun dev');
    expect(await start('here', 'bun test')).toBeUndefined();
    environment.mockReturnValue('docker/box');
    expect(await start('inside', 'bun dev')).toBeUndefined();
    expect(await start('here', 'bun test')).toBe('bun test');
    expect(placed.mock.calls.map(([{ onlyIn }]) => onlyIn)).toEqual([null, null, 'docker/box', 'docker/box']);

    // One that waits inside takes no yes for the machine, and its own yes is for where it waits, also once the project left.
    await saved('later', 'bun lint');
    environment.mockReturnValue('docker/other');
    await sessions.create({ sessionId: 'later', projectId, cols: 80, rows: 24, cwd: folder, command: 'bun lint' });
    environment.mockReturnValue(null);
    sessions.runApproved('later', 'bun lint', folder, null);
    expect(sessions.get('later')?.heldCommand).toBe('bun lint');
    await sessions.runHeld('later');
    await sessions.kill('later');
    expect(await start('later', 'bun lint')).toBe('bun lint');
    environment.mockReturnValue('docker/other');
    expect(await start('later', 'bun lint')).toBeUndefined();
});

describe('the task after a worktree chat', () => {
    const NOT_READY = { kind: 'not-ready', reason: 'Box is not ready' } as const;
    const READY = { kind: 'inside', network: 'net:[42]', home: '/home/dev' } as const;

    /* The entry of a chat that settled in a worktree, for the task the project chose. */
    async function owed(): Promise<RunAfterSettleEntry> {
        await daemon.bundles.work.afterSettleStore.choose(projectId, 'serve');

        return {
            id: 'entry-0',
            projectId,
            target: 'chat-1',
            kind: 'run-after-settle',
            payload: { turnId: 'turn-1', launchId: 'serve', worktree: '/worktrees/shop' }
        } as unknown as RunAfterSettleEntry;
    }

    test('waits while the environment is not ready or its files cannot be reached, and asks no git', async () => {
        const { environments } = daemon.bundles.environments;
        const { afterSettle } = daemon.bundles.launches;
        const list = spyOn(daemon.bundles.git.worktrees, 'list').mockResolvedValue([]);
        const surroundings = spyOn(environments, 'surroundingsOf').mockResolvedValue(NOT_READY);
        const files = spyOn(environments.work, 'of').mockResolvedValue(NOT_READY);
        const entry = await owed();

        expect(await afterSettle.handle(entry)).toBe('wait');
        surroundings.mockResolvedValue(READY);
        expect(await afterSettle.handle(entry)).toBe('wait');
        expect(list).not.toHaveBeenCalled();

        files.mockResolvedValue({ kind: 'ready', fs: new FakeProjectFs() });
        // No worktree of the project any more, so there is nothing left to run.
        expect(await afterSettle.handle(entry)).toBeUndefined();
        expect(list).toHaveBeenCalledTimes(1);
    });

    test('waits when the environment stops while git is asked, and a git that failed by itself is no wait', async () => {
        const { environments } = daemon.bundles.environments;
        const { afterSettle } = daemon.bundles.launches;
        const surroundings = spyOn(environments, 'surroundingsOf').mockResolvedValue({ kind: 'machine', network: MACHINE_NETWORK });
        const list = spyOn(daemon.bundles.git.worktrees, 'list').mockImplementation(async () => {
            surroundings.mockResolvedValue(NOT_READY);
            throw new Error('the way inside broke');
        });
        const entry = await owed();

        expect(await afterSettle.handle(entry)).toBe('wait');

        surroundings.mockResolvedValue({ kind: 'machine', network: MACHINE_NETWORK });
        list.mockRejectedValue(new Error('git was killed'));
        await expect(afterSettle.handle(entry)).rejects.toThrow('git was killed');
    });

    test('looks again once the project can run its work, as the task before a chat does', () => {
        const { environments } = daemon.bundles.environments;
        const { afterSettle, beforeStart } = daemon.bundles.launches;
        const after = spyOn(afterSettle, 'readyAgain');
        const before = spyOn(beforeStart, 'readyAgain');
        environments.ready.set(projectKey('other'), true);
        environments.work.moved(projectKey(projectId));

        expect(before).toHaveBeenCalledTimes(2);
        expect(after.mock.calls.map(([moved]) => moved(projectId))).toEqual([false, true]);
    });
});
