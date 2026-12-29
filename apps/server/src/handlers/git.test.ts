import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodedError } from '@adecore/agents';
import { ANSWER_TIMEOUT_MS, type ServerFrame } from '@ruimte/contracts';
import type { SpawnResult } from '../disk/project-fs.ts';
import { Dispatcher } from '../dispatcher.ts';
import { insideWorktreeRoot } from '../environments/location.ts';
import { insidePlaces } from '../fs/inside-place.ts';
import { BundleStore } from '../git/bundles.ts';
import { currentGit, gitExecutorOn, GitError, MACHINE_GIT } from '../git/run.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { settle } from '../testing/settle.ts';
import { gitArea, type GitDeps } from './git.ts';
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

test('git.clone of a project inside an environment clones there, into its own folders only', async () => {
    const guest = new FakeProjectFs({
        key: 'ext/box/one',
        spawn: (argv, options) => {
            if (argv[1] !== 'clone') {
                return { code: 128, stdout: new Uint8Array(), stderr: 'not a repository' };
            }
            guest.seed({ [`${options.cwd}/${argv.at(-1)}/.git/HEAD`]: 'ref: refs/heads/main' });
            return { code: 0, stdout: new Uint8Array(), stderr: '' };
        }
    }).seed({ '/workspaces/app/README.md': '', '/workspaces/other/README.md': '' });
    const inside = insidePlaces({
        locationOf: (projectId) => (projectId === 'inside' ? { environment: 'ext/box', instance: 'one' } : null),
        fsAt: () => guest,
        worktreeRootOf: (_place, path) => insideWorktreeRoot(path),
        folderOf: async () => '/workspaces/app',
        holdersOf: () => ['phone']
    });
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({ inside }), async (payload) =>
        (payload as { projectId?: string }).projectId === 'inside' ? gitExecutorOn(guest) : MACHINE_GIT
    ).handlers?.(dispatcher);
    const clone = async (path: string): Promise<ServerFrame | undefined> => {
        const frames: ServerFrame[] = [];
        const payload = { actionId: `clone-${path}`, url: 'https://github.com/basmilius/lib.git', path, projectId: 'inside' };
        await dispatcher.handle(
            { id: 'phone', closed: false, send: (frame: ServerFrame) => frames.push(frame) },
            JSON.stringify({ id: 'a', type: 'git.clone', payload })
        );
        // The progress goes out as events before the reply.
        return frames.find((frame) => 'ok' in frame);
    };

    expect(await clone('/workspaces/app/lib')).toMatchObject({ ok: true, result: { path: '/workspaces/app/lib' } });
    expect(guest.spawned.find((run) => run.argv[1] === 'clone')?.argv).toEqual([
        'git',
        'clone',
        '--progress',
        '--',
        'https://github.com/basmilius/lib.git',
        'lib'
    ]);
    expect(guest.exists('/workspaces/app/lib/.git/HEAD')).toBe(true);
    expect(await clone('/workspaces/other/lib')).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    expect(await clone('/workspaces/app/.git/lib')).toMatchObject({ ok: false, error: { code: 'git-state' } });
});

test('git.suggestMessage of a checkout inside an environment reads the diff there and starts the CLI in no folder of that path here', async () => {
    const guest = new FakeProjectFs({
        key: 'ext/box/one',
        spawn: (argv) => {
            const text = (value: string) => ({ code: 0, stdout: new TextEncoder().encode(value), stderr: '' });
            if (argv.includes('--show-toplevel')) {
                return text('/workspaces/app\n');
            }
            if (argv.includes('--name-status')) {
                return text('M\tscore.ts\n');
            }
            return text('@@ -1 +1 @@\n-a\n+b\n');
        }
    }).seed({ '/workspaces/app/score.ts': 'b' });
    const prompts: string[] = [];
    // The machine's text model finds its folder by where git runs for this call (`wiring/agents.ts`).
    const placesOfRuns: string[] = [];
    const writer = {
        provider: { name: 'Claude' } as never,
        run: async (_cwd: string, prompt: string) => {
            prompts.push(prompt);
            placesOfRuns.push(currentGit().fs.key);
            return { code: 0, stdout: '{"subject":"Score b"}', stderr: '' };
        }
    };
    const dispatcher = new Dispatcher();
    gitArea(
        gitDepsWith({
            textModels: { choice: () => null, prepare: async () => writer }
        }),
        async () => gitExecutorOn(guest)
    ).handlers?.(dispatcher);
    const frames: ServerFrame[] = [];
    const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => frames.push(frame) };

    await dispatcher.handle(
        client,
        JSON.stringify({ id: 'a', type: 'git.suggestMessage', payload: { cwd: '/workspaces/app', actionId: 'run-1', projectId: 'inside' } })
    );

    expect(frames[0]).toMatchObject({ ok: true, result: { subject: 'Score b' } });
    expect(prompts[0]).toContain('score.ts');
    expect(placesOfRuns).toEqual(['ext/box/one']);
    expect(guest.spawned.every(({ argv }) => argv[0] === 'git')).toBe(true);
});

test('git.ignoredFiles of a checkout inside an environment is listed with git there', async () => {
    const guest = new FakeProjectFs({
        key: 'ext/box/one',
        spawn: (argv) => {
            const text = (value: string) => ({ code: 0, stdout: new TextEncoder().encode(value), stderr: '' });
            if (argv.includes('--show-toplevel')) {
                return text('/workspaces/app\n\n');
            }
            if (argv.includes('ls-files')) {
                return text('.env\0');
            }
            return { code: 1, stdout: new Uint8Array(), stderr: '' };
        }
    }).seed({ '/workspaces/app/.env': 'KEY=x' });
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith(), async () => gitExecutorOn(guest)).handlers?.(dispatcher);
    const frames: ServerFrame[] = [];

    await dispatcher.handle(
        { id: 'phone', closed: false, send: (frame: ServerFrame) => frames.push(frame) },
        JSON.stringify({ id: 'a', type: 'git.ignoredFiles', payload: { cwd: '/workspaces/app', projectId: 'inside' } })
    );

    expect(frames[0]).toMatchObject({ ok: true, result: { root: '/workspaces/app', files: [{ path: '.env', size: 5, link: false }] } });
});

const TOP = '/workspaces/atlas';
const COMMON = `${TOP}/.git`;
const BUNDLE_BYTES = new TextEncoder().encode('# v2 git bundle\nc0ffee1 refs/ruimte/handoff/x\n\nPACK');

function answered(stdout = ''): SpawnResult {
    return { code: 0, stdout: new TextEncoder().encode(stdout), stderr: '' };
}

/* A repository inside an environment whose git answers what an identity, a bundle and a take-in ask. */
function insideAtlas(): FakeProjectFs {
    const guest: FakeProjectFs = new FakeProjectFs({
        key: 'ext/box/one',
        spawn: async (argv) => {
            const [command, ...args] = argv;
            if (command === 'sh') {
                const [out, ...parts] = args.slice(3);
                const pieces = await Promise.all(parts.map((part) => guest.read(part!)));
                await guest.write(out!, Buffer.concat(pieces), { atomic: false });
                return answered();
            }
            const joined = args.join(' ');
            const answers: Record<string, string> = {
                'rev-parse --show-toplevel --absolute-git-dir': `${TOP}\n${COMMON}\n`,
                'rev-parse --show-toplevel': `${TOP}\n`,
                'rev-parse --path-format=absolute --git-common-dir': `${COMMON}\n`,
                'rev-parse --verify HEAD': 'c0ffee1\n',
                'remote get-url origin': 'https://someone:secret@example.com/atlas.git\n',
                'symbolic-ref --short HEAD': 'main\n',
                'for-each-ref --format=%(objectname) refs/heads': 'c0ffee1\n',
                'rev-list --max-parents=0 c0ffee1': 'r00t\n',
                'bundle list-heads': 'c0ffee1 refs/ruimte/handoff/x\n'
            };
            const answer = Object.entries(answers).find(([asked]) => joined.startsWith(asked));
            if (answer !== undefined) {
                return answered(answer[1]);
            }
            if (joined.startsWith('rev-parse --verify') || joined.includes('commit-tree')) {
                return answered('c0ffee1\n');
            }
            if (args[0] === 'bundle' && args[1] === 'create') {
                await guest.write(args[3]!, BUNDLE_BYTES, { atomic: false });
            }
            return answered(args[0] === 'config' ? 'Someone\n' : '');
        }
    }).seed({ [`${COMMON}/HEAD`]: 'ref: refs/heads/main\n', [`${TOP}/README.md`]: '' });
    return guest;
}

async function askInside(guest: FakeProjectFs, overrides: Partial<GitDeps>, type: string, payload: unknown): Promise<ServerFrame | undefined> {
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith(overrides), async () => gitExecutorOn(guest)).handlers?.(dispatcher);
    const frames: ServerFrame[] = [];
    await dispatcher.handle({ id: 'phone', closed: false, send: (frame: ServerFrame) => frames.push(frame) }, JSON.stringify({ id: 'a', type, payload }));
    return frames.find((frame) => 'ok' in frame);
}

test('git.identity of a checkout inside an environment is read with git there', async () => {
    const guest = insideAtlas();

    const reply = await askInside(guest, {}, 'git.identity', { paths: [TOP] });

    expect(reply).toMatchObject({
        ok: true,
        result: { identities: [{ path: TOP, rootCommits: ['r00t'], remoteUrl: 'https://example.com/atlas.git', branch: 'main', heads: ['c0ffee1'] }] }
    });
    expect(guest.spawned.every(({ argv }) => argv[0] === 'git')).toBe(true);
});

describe('a handoff of a checkout inside an environment', () => {
    let home: string;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'ruimte-git-handoff-inside-'));
    });

    afterEach(async () => {
        await rm(home, { recursive: true, force: true });
    });

    test('git.bundle is made there and kept in the machine store, and work never vouched for there stays so', async () => {
        const guest = insideAtlas();
        const bundles = new BundleStore(home);
        const asked: string[] = [];
        const untrusted = (path: string): boolean => {
            asked.push(`${currentGit().fs.key}:${path}`);
            return true;
        };

        const reply = await askInside(guest, { bundles, checkpoints: { take: async () => 'tree1', head: async () => null }, untrusted }, 'git.bundle', {
            path: TOP,
            from: 'files',
            haves: [],
            name: 'handoff'
        });

        expect(reply).toMatchObject({ ok: true, result: { size: BUNDLE_BYTES.byteLength, commit: 'c0ffee1', untrusted: true } });
        const { bundleId } = (reply as { result: { bundleId: string } }).result;
        expect(new Uint8Array(await readFile(bundles.pathOf(bundleId)))).toEqual(BUNDLE_BYTES);
        expect((await guest.list(`${COMMON}/ruimte-bundles`)).map((entry) => entry.name)).toEqual([]);
        expect(asked).toEqual([`ext/box/one:${TOP}`]);
    });

    test('git.fetchBundle copies the bundle in, takes it in there and makes the worktree inside, untrusted there', async () => {
        const guest = insideAtlas();
        const bundles = new BundleStore(home);
        await bundles.receive('bundle-back-1', 0, BUNDLE_BYTES, BUNDLE_BYTES.byteLength);
        const untrustedAt: string[] = [];
        const worktrees = {
            addFresh: async (top: string, branch: string, _made: unknown, options: { beforeAdd?: (path: string, branch: string) => Promise<void> }) => {
                const path = `/workspaces/worktree/atlas/${branch}`;
                await options.beforeAdd?.(path, branch);
                return { worktree: { path, branch, top } };
            }
        };

        const reply = await askInside(
            guest,
            {
                bundles,
                worktrees: worktrees as never,
                folderOf: async (projectId) => (projectId === 'inside' ? TOP : null),
                untrustFolder: async (path) => {
                    untrustedAt.push(`${currentGit().fs.key}:${path}`);
                }
            },
            'git.fetchBundle',
            {
                projectId: 'inside',
                bundleId: 'bundle-back-1',
                sha256: new Bun.CryptoHasher('sha256').update(BUNDLE_BYTES).digest('hex'),
                branch: 'fix',
                into: 'worktree',
                untrusted: true
            }
        );

        expect(reply).toMatchObject({ ok: true, result: { path: '/workspaces/worktree/atlas/ruimte/fix', branch: 'ruimte/fix' } });
        expect(guest.spawned.some(({ argv }) => argv.join(' ') === `git bundle verify ${COMMON}/ruimte-bundles/bundle-back-1.incoming.bundle`)).toBe(true);
        expect((await guest.list(`${COMMON}/ruimte-bundles`)).map((entry) => entry.name)).toEqual([]);
        expect(untrustedAt).toEqual(['ext/box/one:/workspaces/worktree/atlas/ruimte/fix']);
    });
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
