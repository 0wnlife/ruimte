import { afterAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnChatProcess } from '@adecore/agents/chat';
import { hostFs } from '../disk/host-fs.ts';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { projectKey } from '../disk/place-key.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { startGuestFs, type GuestFs } from '../environments/guest-client.ts';
import { GitActions } from './actions.ts';
import { folderKey } from './checkpoints.ts';
import { abortOperation } from './conflict.ts';
import { diffCheckout } from './diff.ts';
import { gitExecutorOn, onGit, type GitExecutor } from './executor.ts';
import { runGit, streamGit } from './run.ts';
import { readStatusAt } from './status.ts';
import { gitIn, initRepo, NO_WORKTREE_AGENTS } from './test-repo.ts';
import { WorktreeMerge } from './worktree-merge.ts';
import { Worktrees } from './worktrees.ts';

// Git through a `ProjectFs`: the machine's own and a real file guest with no exec prefix, which is what an environment runs.
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-git-inside-')));
const guests: GuestFs[] = [];

afterAll(async () => {
    for (const guest of guests) {
        guest.end();
    }
    await rm(base, { recursive: true, force: true });
});

async function placeOf(name: string): Promise<ProjectFs> {
    if (name === 'host') {
        return hostFs;
    }
    const guest = await startGuestFs({
        place: { kind: 'environment', id: projectKey('guest'), life: 1 },
        prefix: [],
        joinsArguments: false,
        roots: [join(base, name)],
        spawn: spawnChatProcess,
        env: { PATH: process.env.PATH ?? '' },
        cwd: base
    });
    guests.push(guest);
    return guest;
}

const places = ['host', ...(Bun.which('node') === null ? [] : ['guest'])];

for (const name of places) {
    describe.skipIf(process.platform === 'win32')(`git through the ${name} file system`, () => {
        const folder = join(base, name);
        const repo = join(folder, 'app');
        let git: GitExecutor;
        let worktrees: Worktrees;
        let merges: WorktreeMerge;
        let worktree: string;
        /* What whoever notes the merges on the machine heard. */
        const noted: string[] = [];
        const inside = <T>(work: () => Promise<T>): Promise<T> => onGit(git, work);

        test('reads the status of a change', async () => {
            await initRepo(repo, { 'one.txt': 'one\n' });
            git = gitExecutorOn(await placeOf(name));
            worktrees = new Worktrees(join(base, `${name}-home`), NO_WORKTREE_AGENTS);
            merges = new WorktreeMerge(worktrees, NO_WORKTREE_AGENTS);
            merges.provideNotes({
                done: async ({ branch }) => {
                    noted.push(`done ${branch}`);
                },
                waits: ({ branch }) => {
                    noted.push(`waits ${branch}`);
                }
            });
            await writeFile(join(repo, 'two.txt'), 'two\n');

            const status = await inside(() => readStatusAt(repo));

            expect(status.root).toBe(repo);
            expect(status.branch).toBe('main');
            expect(status.files.map((file) => file.path)).toEqual(['two.txt']);
        });

        test('commits it', async () => {
            const result = await inside(() =>
                new GitActions().run({ cwd: repo, actionId: 'commit', kind: 'commit', subject: 'add two', stageAll: true }, () => undefined)
            );

            expect(result.summary).not.toBe('');
            expect((await gitIn(repo, ['log', '-1', '--format=%s'])).trim()).toBe('add two');
            expect((await inside(() => readStatusAt(repo))).files).toEqual([]);
        });

        test('starts in a folder a process inside can write only when it runs inside itself', async () => {
            const stop = provideInsideFolders({ folders: () => [folder], worktreeFolders: () => [] });

            try {
                const status = inside(() => runGit(['status'], repo));

                if (name === 'host') {
                    await expect(status).rejects.toMatchObject({ code: 'runs-inside' });
                } else {
                    expect((await status).code).toBe(0);
                }
            } finally {
                stop();
            }
        });

        test('adds a worktree beside the repository and lists it', async () => {
            const told: unknown[] = [];
            const stop = worktrees.subscribe('c1', (event) => told.push(event.payload));
            worktrees.provideProjects((environment) => (environment === projectKey('guest') ? ['atlas', 'web'] : []));
            const { worktree: made } = await inside(() => worktrees.add(repo, 'feature'));
            stop();
            worktree = made.path;
            // Every project of the environment by its name, so none takes it for a repository of the machine.
            expect(told).toEqual(
                name === 'host'
                    ? [{ repo }]
                    : [
                          { repo, projectId: 'atlas' },
                          { repo, projectId: 'web' }
                      ]
            );

            // The machine's own file system keeps the machine's worktree folder; inside, they go beside the repository.
            expect(worktree).toBe(name === 'host' ? join(worktrees.root, folderKey(repo), 'feature') : join(folder, 'worktree', 'app', 'feature'));
            const listed = await inside(() => worktrees.list(repo, { inspect: true }));
            expect(listed.map((entry) => [entry.path, entry.branch])).toEqual([[worktree, 'feature']]);
        });

        test('diffs and merges the worktree into main', async () => {
            await mkdir(join(worktree, 'src'), { recursive: true });
            await writeFile(join(worktree, 'src', 'three.txt'), 'three\n');
            const diff = await inside(() => diffCheckout(worktree, null));
            expect(diff.files?.map((file) => file.path)).toEqual(['src/three.txt']);

            const merged = await inside(() =>
                merges.merge({ repo, path: worktree, actionId: 'merge', strategy: 'merge', commitFirst: true, subject: 'add three' }, () => undefined)
            );

            expect(merged.into).toBe('main');
            expect((await gitIn(repo, ['show', 'main:src/three.txt'])).trim()).toBe('three');
            expect(noted).toEqual(name === 'host' ? ['done feature'] : []);
        });

        test('tells only of the merges of the machine that one waits for a person', async () => {
            const { worktree: made } = await inside(() => worktrees.add(repo, 'clash'));
            await writeFile(join(made.path, 'one.txt'), 'theirs\n');
            await writeFile(join(repo, 'one.txt'), 'ours\n');
            await gitIn(repo, ['commit', '--quiet', '--all', '--message', 'ours']);
            noted.length = 0;

            const merged = await inside(() =>
                merges.merge({ repo, path: made.path, actionId: 'clash', strategy: 'merge', commitFirst: true, subject: 'theirs' }, () => undefined)
            );

            expect(merged.conflicts).toEqual(['one.txt']);
            expect(noted).toEqual(name === 'host' ? ['waits clash'] : []);
            await inside(() => abortOperation(repo));
            await inside(() => worktrees.remove(repo, made.path, { force: true }));
        });

        test('removes the worktree and its branch', async () => {
            const removed = await inside(() => worktrees.remove(repo, worktree));

            expect(removed.branchDeleted).toBe(true);
            expect(await inside(() => worktrees.list(repo))).toEqual([]);
        });

        test('runs nothing a folder laid out as a bare repository asks for', async () => {
            const planted = join(repo, 'planted');
            const ran = join(folder, 'planted-ran');
            await gitIn(repo, ['init', '--quiet', '--bare', planted]);
            await gitIn(repo, ['config', '--file', join(planted, 'config'), 'alias.look', `!touch ${ran}`]);

            await inside(() => runGit(['look'], planted));

            expect(await Bun.file(ran).exists()).toBe(false);
        });

        test('ends a hook that hangs when a person cancels, with everything it started', async () => {
            const hook = join(repo, '.git', 'hooks', 'pre-commit');
            await writeFile(hook, '#!/bin/sh\necho waiting >&2\nsleep 600\n');
            await chmod(hook, 0o755);
            let cancel = (): void => undefined;

            const { code } = await inside(() =>
                streamGit(['commit', '--allow-empty', '--message', 'never'], repo, {
                    onSpawn: (kill) => {
                        cancel = kill;
                    },
                    onLine: () => cancel()
                })
            );

            expect(code).not.toBe(0);
            expect((await gitIn(repo, ['log', '-1', '--format=%s'])).trim()).not.toBe('never');
        });
    });
}
