import { describe, expect } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, test } from '../testing/machine-test.ts';
import { gitIn, initRepo, NO_WORKTREE_AGENTS, repoSnapshots, type RepoSnapshots } from './test-repo.ts';
import { worktreeLosses } from './worktree-losses.ts';
import { Worktrees } from './worktrees.ts';

/* A repository with one worktree, which counts as one that goes with its environment. */
let snapshots: RepoSnapshots;
let repo: string;
let fix: string;
let worktrees: Worktrees;

const losses = () => worktreeLosses(worktrees, repo, (path) => path === fix);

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
        expect(await worktreeLosses(worktrees, repo, () => false)).toEqual([]);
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

    test('cannot be told when the repository is a copy itself, and is nothing of a worktree that is gone already', async () => {
        await expect(worktreeLosses(worktrees, repo, () => true)).rejects.toThrow('itself only inside');
        await rm(fix, { recursive: true });
        expect(await losses()).toEqual([]);
    });
});
