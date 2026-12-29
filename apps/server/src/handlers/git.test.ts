import { expect, jest, test } from 'bun:test';
import { CodedError } from '@adecore/agents';
import { ANSWER_TIMEOUT_MS, type ServerFrame } from '@ruimte/contracts';
import { Dispatcher } from '../dispatcher.ts';
import { GitError } from '../git/run.ts';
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

test('a status git does not finish in time is answered with why, before the client gives up on the request', async () => {
    jest.useFakeTimers();

    try {
        const statuses = { watch: async () => undefined, status: () => new Promise<never>(() => undefined) };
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
            expect(reply).toMatchObject({ ok: false, error: { code: 'git-failed', message: 'Git takes longer than 50 seconds to read this folder.' } });
        }
    } finally {
        jest.useRealTimers();
    }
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

test('git.worktreeSets tells the port of a set, and reads its members only for a client that did not turn that off', async () => {
    const inspected: boolean[] = [];
    const dispatcher = new Dispatcher();
    const set = { path: '/wt/try/app', branch: 'try', members: [{ label: 'api', main: '/app/api', path: '/wt/try/app/api' }], skipped: [] };
    gitArea(
        gitDepsWith({
            sets: {
                list: async (_folder: string, { inspect }: { inspect: boolean }) => {
                    inspected.push(inspect);

                    return [set];
                }
            } as never,
            tests: { describeAll: async (listed) => listed.map((one) => ({ ...one, tests: {} })) },
            ports: { describeAll: (listed: object[]) => listed.map((one) => ({ ...one, port: 4310 })) } as never
        })
    ).handlers?.(dispatcher);
    const replies: ServerFrame[] = [];
    const client = { id: 'desktop', closed: false, send: (frame: ServerFrame) => replies.push(frame) };

    await dispatcher.handle(client, JSON.stringify({ id: 'a', type: 'git.worktreeSets', payload: { folder: '/app' } }));
    await dispatcher.handle(client, JSON.stringify({ id: 'b', type: 'git.worktreeSets', payload: { folder: '/app', inspect: false } }));

    expect(inspected).toEqual([true, false]);
    expect(replies).toMatchObject([{ result: { sets: [{ port: 4310, members: [{ tests: {} }] }] } }, { result: { sets: [{ ...set, port: 4310 }] } }]);
    expect(JSON.stringify(replies[1])).not.toContain('tests');
});

test('git.worktreeSetAdd makes a set for the person, after the folder and the port they typed are judged', async () => {
    const added: unknown[] = [];
    const dispatcher = new Dispatcher();
    gitArea(
        gitDepsWith({
            sets: {
                addOrOpen: async (folder: string, want: object, origin: object) => {
                    added.push({ folder, want, origin });

                    return { set: { path: '/wt/try/app', branch: 'try', members: [], skipped: [] }, created: true };
                }
            } as never,
            ports: {
                requireFree: async (_projectId: string, port: number) => {
                    if (port === 4310) {
                        throw new CodedError('port-taken', 'Port 4310 is in use.');
                    }
                },
                describeAll: (listed: object[]) => listed.map((one) => ({ ...one, port: 4311 }))
            } as never,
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
    const ask = (payload: object): Promise<void> => dispatcher.handle(client, JSON.stringify({ id: 'a', type: 'git.worktreeSetAdd', payload }));

    await ask({ folder: '/home/auth', branch: 'try' });
    await ask({ folder: '/app', branch: 'try', projectId: 'app', port: 4310 });
    await ask({ folder: '/app', branch: 'try', projectId: 'app', port: 4311 });

    expect(replies).toMatchObject([
        { ok: false, error: { code: 'machine-state' } },
        { ok: false, error: { code: 'port-taken' } },
        { ok: true, result: { created: true, set: { path: '/wt/try/app', port: 4311 } } }
    ]);
    expect(added).toEqual([{ folder: '/app', want: { branch: 'try', port: 4311 }, origin: { madeBy: 'client', projectId: 'app' } }]);
});
