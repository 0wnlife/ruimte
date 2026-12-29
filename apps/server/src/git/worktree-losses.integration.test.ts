import { describe, expect } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, test } from '../testing/machine-test.ts';
import { gitIn, initRepo, NO_WORKTREE_AGENTS, repoSnapshots, type RepoSnapshots } from './test-repo.ts';
import { repositoriesInside, worktreeLosses } from './worktree-losses.ts';
import { Worktrees } from './worktrees.ts';

/* A repository with one worktree, which counts as one that goes with its environment. */
let snapshots: RepoSnapshots;
let repo: string;
let fix: string;
let worktrees: Worktrees;

const losses = async () => (await worktreeLosses(worktrees, repo, (path) => path === fix)).withWork;

beforeAll(async () => {
    snapshots = await repoSnapshots('ruimte-git-losses');
    repo = join(snapshots.root, 'repo');
    fix = join(snapshots.root, 'fix');
    await initRepo(repo, { 'a.txt': 'a\n' });
    await gitIn(repo, ['worktree', 'add', '-b', 'fix', fix]);
    await snapshots.take('main');
});

afterAll(async () => {
    await snapshots.dispose();
});

beforeEach(async () => {
    await snapshots.restore('main');
    worktrees = new Worktrees(join(snapshots.root, 'home'), NO_WORKTREE_AGENTS, () => 1);
});

async function commit(message: string): Promise<void> {
    await writeFile(join(fix, 'a.txt'), `${message}\n`);
    await gitIn(fix, ['commit', '-am', message]);
}

describe('what a worktree takes along', () => {
    test('is nothing while a branch holds every commit, pushed or merged or not', async () => {
        await commit('on the branch');
        expect(await losses()).toEqual([]);
    });

    test('is what is changed or new', async () => {
        await writeFile(join(fix, 'a.txt'), 'changed\n');
        await writeFile(join(fix, 'new.txt'), 'new\n');
        expect(await losses()).toEqual([{ path: fix, changed: 1, untracked: 1, commits: 0, operation: null }]);
        // The same worktree on this machine stays.
        expect(await worktreeLosses(worktrees, repo, () => false)).toEqual({ looked: [], withWork: [] });
    });

    test('is a commit only its detached HEAD leads to, until a branch or a tag does', async () => {
        await gitIn(fix, ['checkout', '--detach']);
        expect(await losses()).toEqual([]);
        await commit('one');
        await commit('two');
        expect(await losses()).toEqual([{ path: fix, changed: 0, untracked: 0, commits: 2, operation: null }]);
        await gitIn(fix, ['tag', 'kept']);
        expect(await losses()).toEqual([]);
    });

    test('is a merge that stopped halfway', async () => {
        await commit('theirs');
        await writeFile(join(repo, 'a.txt'), 'ours\n');
        await gitIn(repo, ['commit', '-am', 'ours']);
        await gitIn(fix, ['merge', 'main']).catch(() => undefined);
        expect(await losses()).toMatchObject([{ path: fix, operation: 'merge' }]);
    });

    test('cannot be told of one git finds and nobody here does, unless a lock keeps git from saying so', async () => {
        const { main, entries } = await worktrees.located(repo);
        const [seen] = entries.filter(({ path }) => path === fix);
        const other = {
            ...seen!,
            path: join(snapshots.root, 'other'),
            printed: join(snapshots.root, 'other'),
            standing: { kind: 'hidden' as const, where: 'elsewhere' }
        };
        const looked = async (...hidden: (typeof other)[]) =>
            await worktreeLosses(
                { sets: worktrees.sets, operationIn: (path) => worktrees.operationIn(path), located: async () => ({ main, entries: hidden }) },
                repo,
                () => true
            );

        await gitIn(repo, ['worktree', 'lock', fix]);
        const locked = { ...seen!, lock: 'other' as const, standing: other.standing };

        expect(await looked(locked)).toEqual({ looked: [], withWork: [] });
        await expect(looked(locked, other)).rejects.toMatchObject({ code: 'worktree-elsewhere' });
    });

    test('names what it looked at, and is nothing of a worktree that is gone already', async () => {
        expect((await worktreeLosses(worktrees, repo, (path) => path === fix)).looked).toEqual([fix]);
        await rm(fix, { recursive: true });
        expect(await losses()).toEqual([]);
    });
});

describe('the repositories a check looks at', () => {
    test('are that of the folder, those in it and the named ones, also where the panel does not look', async () => {
        const src = join(repo, 'src');
        const nested = join(src, 'vendor');
        const deep = join(src, 'packages', 'a', 'api');

        await initRepo(nested, { 'v.txt': 'v\n' });
        await initRepo(deep, { 'd.txt': 'd\n' });
        expect(new Set(await repositoriesInside(src, []))).toEqual(new Set([repo, nested]));
        expect(new Set(await repositoriesInside(src, [deep, join(src, 'gone')]))).toEqual(new Set([repo, nested, deep]));
    });

    test('are none of a folder in no repository, and a failure when git cannot read one', async () => {
        const plain = join(snapshots.root, 'home', 'plain');

        await mkdir(plain, { recursive: true });
        expect(await repositoriesInside(plain, [])).toEqual([]);
        await writeFile(join(repo, '.git', 'config'), 'not a config\n');
        await expect(repositoriesInside(repo, [])).rejects.toThrow('bad config');
        await rm(join(repo, '.git', 'HEAD'));
        await expect(repositoriesInside(repo, [])).rejects.toThrow('cannot read the repository');
    });
});
