import { expect, jest, test } from 'bun:test';
import { CodedError } from '@adecore/agents';
import { ANSWER_TIMEOUT_MS, type ServerFrame } from '@ruimte/contracts';
import { hostFs } from '../disk/host-fs.ts';
import { projectKey } from '../disk/place-key.ts';
import { Dispatcher } from '../dispatcher.ts';
import { GitError } from '../git/run.ts';
import { GitStatusWatcher } from '../git/status-watcher.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { answer, scriptedGit } from '../testing/scripted-git.ts';
import { settle } from '../testing/settle.ts';
import { gitArea } from './git.ts';
import { gitDepsWith, HOME_WITHOUT_STATE, OWNER } from './test-helpers.ts';

test('git.suggestMessage asks the machine text model with the request hint, so a refusal reaches the client before any CLI runs', async () => {
    const asked: (string | undefined)[] = [];
    const textModels = {
        choice: () => ({ provider: 'codex', model: null }),
        prepare: async (hint?: string) => {
            asked.push(hint);

            throw new GitError('git-failed', 'This machine writes short texts with Codex, which is not Claude.');
        }
    };
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({ textModels })).handlers?.(dispatcher);
    const replies: ServerFrame[] = [];
    const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => replies.push(frame) };

    await dispatcher.handle(client, JSON.stringify({ id: 'a', type: 'git.suggestMessage', payload: { cwd: '/repo', actionId: 'run-1', provider: 'claude' } }));

    expect(asked).toEqual(['claude']);
    expect(replies[0]).toMatchObject({ ok: false, error: { code: 'git-failed', message: expect.stringContaining('Codex') } });
});

test('nothing of a project bound to an environment is bundled with the git of the machine', async () => {
    const mounted = new FakeProjectFs({ place: { kind: 'mounted', id: projectKey('bound'), life: 1 } }).seed({ '/work/app/a.ts': '' });
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({ folderOf: async () => '/work/app', placeOf: async () => ({ kind: 'ready', fs: mounted }) })).handlers?.(dispatcher);
    const frames: ServerFrame[] = [];
    const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => frames.push(frame) };

    for (const [type, payload] of Object.entries({
        'git.bundle': { path: '/work/app', from: 'files', haves: [], name: 'handoff' },
        'git.fetchBundle': { projectId: 'bound', bundleId: 'bundle-back-1', sha256: 'a'.repeat(64), branch: 'fix', into: 'worktree' }
    })) {
        await dispatcher.handle(client, JSON.stringify({ id: type, type, payload }));
    }

    const refused = { ok: false, error: { code: 'git-failed', message: expect.stringContaining('work runs inside an environment') } };
    expect(frames).toMatchObject([refused, refused]);
    expect(mounted.ran).toEqual([]);
});

test('no git request falls back to the machine while the environment of its checkout is not ready', async () => {
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({ placeOf: async () => ({ kind: 'not-ready', reason: 'The environment is still starting.' }) })).handlers?.(dispatcher);
    const replies: ServerFrame[] = [];
    const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => replies.push(frame) };

    await dispatcher.handle(client, JSON.stringify({ id: 'repos', type: 'git.repos', payload: { folder: '/work' } }));

    expect(replies).toEqual([{ id: 'repos', ok: false, error: { code: 'runs-inside', message: 'The environment is still starting.' } }]);
});

test('a status git does not finish in time is answered with why, before the client gives up on the request', async () => {
    jest.useFakeTimers();

    try {
        const statuses = { expect: () => undefined, expects: () => true, watch: async () => undefined, status: () => new Promise<never>(() => undefined) };
        const dispatcher = new Dispatcher();
        gitArea(gitDepsWith({ statuses: statuses as never })).handlers?.(dispatcher);
        const replies: ServerFrame[] = [];
        const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => replies.push(frame) };

        const status = dispatcher.handle(client, JSON.stringify({ id: 'status', type: 'git.status', payload: { cwd: '/repo' } }));
        const watch = dispatcher.handle(client, JSON.stringify({ id: 'watch', type: 'git.watch', payload: { cwd: '/repo', status: true } }));

        // The limit starts once the folder is judged, a few turns of the event loop in.
        await settle();

        jest.advanceTimersByTime(ANSWER_TIMEOUT_MS);
        await Promise.all([status, watch]);

        expect(replies.map((reply) => ('id' in reply ? reply.id : null)).sort()).toEqual(['status', 'watch']);

        for (const reply of replies) {
            expect(reply).toMatchObject({
                ok: false,
                error: { code: 'git-failed', message: 'Git takes longer than 50 seconds in this folder. What it started goes on.' }
            });
        }
    } finally {
        jest.useRealTimers();
    }
});

test('any other git request is answered in time too, also while its place is looked up, but for one a person ends themselves', async () => {
    jest.useFakeTimers();

    try {
        const dispatcher = new Dispatcher();
        gitArea(gitDepsWith({ placeOf: () => new Promise<never>(() => undefined) })).handlers?.(dispatcher);
        const replies: ServerFrame[] = [];
        const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => replies.push(frame) };

        const log = dispatcher.handle(client, JSON.stringify({ id: 'log', type: 'git.log', payload: { cwd: '/repo' } }));
        void dispatcher.handle(
            client,
            JSON.stringify({ id: 'clone', type: 'git.clone', payload: { url: 'https://example.com/a.git', path: '/repo', actionId: 'c' } })
        );
        await settle();
        jest.advanceTimersByTime(ANSWER_TIMEOUT_MS);
        await log;

        expect(replies).toMatchObject([{ id: 'log', ok: false, error: { code: 'git-failed', message: expect.stringContaining('50 seconds') } }]);
    } finally {
        jest.useRealTimers();
    }
});

test('a path inside that leads into a folder of the machine is judged and run as the path here', async () => {
    const inside = '/.ruimte-inside/0123456789ab/workspaces/app';
    const placed: string[] = [];
    const judged: string[] = [];
    const dispatcher = new Dispatcher();
    gitArea(
        gitDepsWith({
            places: { ownPathOf: async (path) => path.replace(inside, '/home/dev/app') },
            placeOf: async (folder) => {
                placed.push(folder);

                return { kind: 'ready', fs: hostFs };
            },
            machineHome: {
                ...HOME_WITHOUT_STATE,
                refuse: async (path) => {
                    judged.push(path);

                    throw new CodedError('machine-state', 'not handed out');
                }
            }
        })
    ).handlers?.(dispatcher);
    const replies: ServerFrame[] = [];
    const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => replies.push(frame) };

    await dispatcher.handle(client, JSON.stringify({ id: 'a', type: 'git.diff', payload: { cwd: `${inside}/home`, scope: 'commit' } }));
    await dispatcher.handle(client, JSON.stringify({ id: 'b', type: 'git.workingAgents', payload: { paths: [`${inside}/home`] } }));

    expect(replies).toMatchObject([{ error: { code: 'machine-state' } }, { error: { code: 'machine-state' } }]);
    expect(new Set([...placed, ...judged])).toEqual(new Set(['/home/dev/app/home']));
});

test('git.workingAgents answers who works in the checkouts, and refuses a path in the state of the machine', async () => {
    const asked: (readonly string[])[] = [];
    const dispatcher = new Dispatcher();
    gitArea(
        gitDepsWith({
            workingAgents: async (checkouts) => {
                asked.push(checkouts);

                return [{ nodeId: 'chat-lexer', title: 'Lexer' }];
            },
            machineHome: {
                ...HOME_WITHOUT_STATE,
                refuse: async (path) => {
                    if (path === '/home/auth') {
                        throw new CodedError('machine-state', 'That is the state of this machine.');
                    }
                }
            }
        })
    ).handlers?.(dispatcher);
    const replies: ServerFrame[] = [];
    const client = { id: 'desktop', closed: false, send: (frame: ServerFrame) => replies.push(frame) };

    await dispatcher.handle(client, JSON.stringify({ id: 'a', type: 'git.workingAgents', payload: { paths: ['/repo'] } }));
    await dispatcher.handle(client, JSON.stringify({ id: 'b', type: 'git.workingAgents', payload: { paths: ['/repo', '/home/auth'] } }));

    expect(replies[0]).toMatchObject({ ok: true, result: { agents: [{ nodeId: 'chat-lexer', title: 'Lexer' }] } });
    expect(replies[1]).toMatchObject({ ok: false, error: { code: 'machine-state' } });
    expect(asked).toEqual([['/repo']]);
});

test('a bundle that cannot be removed when its client goes ends in no rejection, which would end the daemon', async () => {
    const bundles = { letGo: () => Promise.reject(new Error('EBUSY')) };
    const area = gitArea(gitDepsWith({ bundles: bundles as never }));

    expect(await area.closed?.('phone', OWNER)).toBeUndefined();
});

test('git.worktree-list reads the tests of a worktree only for a client that has the work counted, as it is what costs git calls', async () => {
    const replies: ServerFrame[] = [];
    const dispatcher = new Dispatcher();
    const worktree = { path: '/wt/lexer', branch: 'lexer' };
    gitArea(
        gitDepsWith({
            worktrees: { list: async () => [worktree] } as never,
            tests: { describeAll: async (listed) => listed.map((one) => ({ ...one, tests: {} })) }
        })
    ).handlers?.(dispatcher);
    const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => replies.push(frame) };

    await dispatcher.handle(client, JSON.stringify({ id: 'a', type: 'git.worktree-list', payload: { repo: '/repo' } }));
    await dispatcher.handle(client, JSON.stringify({ id: 'b', type: 'git.worktree-list', payload: { repo: '/repo', inspect: true } }));

    expect(replies).toMatchObject([{ result: { worktrees: [worktree] } }, { result: { worktrees: [{ ...worktree, tests: {} }] } }]);
    expect(JSON.stringify(replies[0])).not.toContain('tests');
});

test('a watch asked while its environment is not ready is refused with the reason, kept, and let go like any other', async () => {
    const statuses = new GitStatusWatcher('linux');
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({ statuses, placeOf: async () => ({ kind: 'not-ready', reason: 'the container is stopped' }) })).handlers?.(dispatcher);
    const frames: ServerFrame[] = [];
    const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => frames.push(frame) };
    const ask = async (type: string) => await dispatcher.handle(client, JSON.stringify({ id: type, type, payload: { cwd: '/repo' } }));

    await ask('git.watch');
    expect(frames).toMatchObject([{ ok: false, error: { message: 'the container is stopped' } }]);
    expect(statuses.expects('phone', '/repo')).toBe(true);

    await ask('git.unwatch');
    expect(frames[1]).toMatchObject({ ok: true });
    expect(statuses.expects('phone', '/repo')).toBe(false);
});

test('git.identity asks git of each folder where the work in it runs', async () => {
    const bound = new FakeProjectFs({
        place: { kind: 'mounted', id: projectKey('bound'), life: 1 },
        spawn: scriptedGit({
            'rev-parse --show-toplevel --absolute-git-dir': answer('/bound\n/bound/.git\n'),
            'remote get-url origin': answer('https://example.com/a.git\n')
        })
    }).seed({ '/bound/.git/HEAD': '' });
    const dispatcher = new Dispatcher();
    gitArea(
        gitDepsWith({
            placeOf: async (folder) => (folder === '/bound' ? { kind: 'ready', fs: bound } : { kind: 'not-ready', reason: 'stopped' })
        })
    ).handlers?.(dispatcher);
    const frames: ServerFrame[] = [];

    await dispatcher.handle(
        { id: 'phone', closed: false, send: (frame: ServerFrame) => frames.push(frame) },
        JSON.stringify({ id: 'a', type: 'git.identity', payload: { paths: ['/bound', '/stopped'] } })
    );

    expect(frames[0]).toMatchObject({
        ok: true,
        result: {
            identities: [
                { path: '/bound', remoteUrl: 'https://example.com/a.git' },
                { path: '/stopped', error: 'timed-out' }
            ]
        }
    });
});
