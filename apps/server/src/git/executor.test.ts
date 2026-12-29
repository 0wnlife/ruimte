import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Schedule } from '@adecore/agents';
import type { GitStatus } from '@ruimte/contracts';
import { ProjectFsError, type SpawnOptions, type SpawnResult } from '../disk/project-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import type { SessionEvent } from '../wire.ts';
import { currentGit, gitExecutorOn, MACHINE_GIT, onGit, repositoryRoot, runGit, streamGit } from './run.ts';
import { GitStatusWatcher } from './status-watcher.ts';
import { noRepository } from './status.ts';
import type { WorktreeAgents } from './worktree-merge.ts';
import { insideWorktreeFolder } from './worktree-root.ts';
import { Worktrees } from './worktrees.ts';

const NO_WORKTREE_AGENTS: WorktreeAgents = { in: () => [], stop: async () => undefined };

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function answer(stdout = '', code = 0, stderr = ''): SpawnResult {
    return { code, stdout: encode(stdout), stderr };
}

/* A fake inside with the folders the runs start in. */
function insideFs(spawn: (argv: readonly string[], options: SpawnOptions) => SpawnResult): FakeProjectFs {
    return new FakeProjectFs({ key: 'env/one', spawn }).seed({ '/work/app/src/a.ts': 'a' });
}

/* A git inside that answers by the first arguments it was asked with, and fails what it was not told about. */
function scripted(answers: Record<string, SpawnResult | ((argv: readonly string[], options: SpawnOptions) => SpawnResult)>) {
    return (argv: readonly string[], options: SpawnOptions): SpawnResult => {
        const asked = argv.slice(1).join(' ');
        const key = Object.keys(answers)
            .sort((left, right) => right.length - left.length)
            .find((prefix) => asked.startsWith(prefix));
        if (key === undefined) {
            return answer('', 128, `not scripted: ${asked}`);
        }
        const found = answers[key]!;
        return typeof found === 'function' ? found(argv, options) : found;
    };
}

describe('the git executor', () => {
    test('is the machine unless a run says otherwise', async () => {
        expect(currentGit()).toBe(MACHINE_GIT);
        const fs = new FakeProjectFs({ key: 'env/one', spawn: scripted({}) });
        const inside = gitExecutorOn(fs);

        expect(onGit(inside, () => currentGit())).toBe(inside);
        expect(await onGit(inside, async () => (await Promise.resolve(), currentGit()))).toBe(inside);
        expect(currentGit()).toBe(MACHINE_GIT);
    });

    test('runs git through the port with the argv, folder, environment and input it was given', async () => {
        const fs = insideFs(scripted({ 'check-ignore': answer('dist/\0', 0) }));
        const result = await onGit(gitExecutorOn(fs), () => runGit(['check-ignore', '-z', '--stdin'], '/work/app', { stdin: 'dist/\0', env: { A: '1' } }));

        expect(result).toEqual({ code: 0, stdout: 'dist/\0', stderr: '' });
        expect(fs.spawned).toHaveLength(1);
        expect(fs.spawned[0]!.argv).toEqual(['git', 'check-ignore', '-z', '--stdin']);
        expect(fs.spawned[0]!.options).toMatchObject({ cwd: '/work/app', stdin: 'dist/\0', env: { A: '1' } });
    });

    test('reads a run the port ended or could not start as git that could not run', async () => {
        const fs = insideFs((argv: readonly string[]) => {
            throw new ProjectFsError(argv.includes('slow') ? 'timeout' : 'ended', 'the file guest ended');
        });
        const inside = gitExecutorOn(fs);

        expect(await onGit(inside, () => runGit(['status'], '/work'))).toEqual({ code: 128, stdout: '', stderr: 'the file guest ended' });
        expect(await onGit(inside, () => runGit(['slow'], '/work', { timeoutMs: 10 }))).toMatchObject({ code: 128, timedOut: true });
    });

    test('streams lines once the run inside ended, with no environment of the machine', async () => {
        const fs = insideFs(scripted({ push: answer('one\ntwo\n', 1, 'remote: three\r') }));
        const lines: string[] = [];
        const result = await onGit(gitExecutorOn(fs), () => streamGit(['push'], '/work', { onLine: (line) => lines.push(line) }));

        expect(result).toEqual({ code: 1, stdout: 'one\ntwo\n', stderr: 'remote: three\r' });
        expect(lines).toEqual(['one', 'two', 'remote: three']);
        expect(fs.spawned[0]!.options.env).toEqual({ GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
    });

    test('answers paths inside as git printed them', async () => {
        const fs = insideFs(scripted({ 'rev-parse --show-toplevel': answer('/work/app\n') }));

        expect(await onGit(gitExecutorOn(fs), () => repositoryRoot('/work/app/src'))).toBe('/work/app');
    });
});

describe('worktrees inside an environment', () => {
    let home: string;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'ruimte-inside-wt-'));
    });

    afterEach(async () => {
        await rm(home, { recursive: true, force: true });
    });

    test('go beside the repository there, with the register kept on the machine by environment and path', async () => {
        const list = 'worktree /work/app\nHEAD abc\nbranch refs/heads/main\n\n';
        const fs = new FakeProjectFs({
            key: 'env/one',
            spawn: scripted({
                'worktree list --porcelain': answer(list),
                'rev-parse --show-toplevel': answer('/work/app\n'),
                'rev-parse --verify --quiet --end-of-options refs/heads/feature': answer('', 1),
                'for-each-ref --format=%(refname:lstrip=2) refs/heads': answer('main\n'),
                'rev-parse --abbrev-ref HEAD': answer('main\n'),
                'rev-parse HEAD': answer('abc\n'),
                // A number of its own, so the machine's processors do not show in the arguments.
                'config --get checkout.workers': answer('1\n'),
                'worktree add': answer()
            })
        });
        fs.seed({ '/work/app/README.md': 'hi' });
        const worktrees = new Worktrees(
            home,
            NO_WORKTREE_AGENTS,
            () => 5,
            () => '/machine/worktrees'
        );

        const made = await onGit(gitExecutorOn(fs), () => worktrees.add('/work/app', 'feature'));

        expect(made.worktree.path).toBe('/work/worktree/app/feature');
        expect(made.worktree.from).toEqual({ branch: 'main', commit: 'abc' });
        expect(fs.exists('/work/worktree/app')).toBe(true);
        expect(fs.spawned.map((run) => run.argv.slice(1)).find((args) => args[0] === 'worktree' && args[1] === 'add')).toEqual([
            'worktree',
            'add',
            '-b',
            'feature',
            '/work/worktree/app/feature',
            'abc'
        ]);
        // The register is the machine's, apart from that of a repository of the same path on the machine.
        expect(await readdir(join(home, 'worktrees', 'inside'))).toHaveLength(1);
        expect(await onGit(gitExecutorOn(fs), () => worktrees.listedAndMade('/work/app')).then(({ made }) => made)).toEqual(['/work/worktree/app/feature']);
    });

    test('follow a root a person chose for the environment', () => {
        expect(insideWorktreeFolder('/work/app')).toBe('/work/worktree/app');
        expect(insideWorktreeFolder('/work/app', '/trees')).toMatch(/^\/trees\/app-[0-9a-f]{8}$/);
    });
});

describe('the status watcher inside an environment', () => {
    test('watches through the port and reads every status under the environment it was asked in', async () => {
        const fs = new FakeProjectFs({
            key: 'env/one',
            spawn: scripted({
                'rev-parse --show-toplevel': answer('/work/app\n'),
                'ls-files -z': answer('a.ts\0'),
                'rev-parse --path-format=absolute --git-common-dir': answer('/work/app/.git\n'),
                'check-ignore': answer('', 1)
            })
        });
        fs.seed({ '/work/app/a.ts': 'a' });
        const scheduled: Array<() => unknown> = [];
        const schedule: Schedule = (run) => {
            scheduled.push(run);
            return () => undefined;
        };
        const readIn: string[] = [];
        const read = async (root: string): Promise<GitStatus> => {
            readIn.push(`${currentGit().fs.key} ${root}`);
            return { ...noRepository(), root, branch: `b${readIn.length}` };
        };
        const watcher = new GitStatusWatcher(
            'linux',
            {
                watch: () => {
                    throw new Error('the machine is never watched for a checkout inside');
                },
                schedule
            },
            () => 0,
            read
        );
        const events: SessionEvent[] = [];
        watcher.subscribe('c1', (event) => events.push(event));
        const inside = gitExecutorOn(fs);

        await onGit(inside, () => watcher.watch('c1', '/work/app'));
        fs.touch('/work/app/a.ts');
        expect(scheduled).toHaveLength(1);
        await scheduled[0]!();

        expect(readIn).toEqual(['env/one /work/app']);
        expect(events.map((event) => event.event)).toEqual(['git.status', 'git.changed']);
        expect(events[1]!.payload).toEqual({ cwd: '/work/app', changedPaths: ['/work/app/a.ts'] });
        watcher.detachAll('c1');
    });
});
