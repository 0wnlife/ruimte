import { describe, expect, spyOn } from 'bun:test';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { afterAll, beforeAll, beforeEach, test } from '../testing/machine-test.ts';
import type { Listed } from './refs.ts';
import * as runner from './run.ts';
import { forgetBase } from './status.ts';
import { gitIn, initRepo, NO_WORKTREE_AGENTS, repoSnapshots, type RepoSnapshots } from './test-repo.ts';
import type { WorktreeAgents } from './worktree-merge.ts';
import { locateWorktrees, type LocatedWorktree, type RememberedElsewhere } from './worktree-places.ts';
import type { WorktreeRecord } from './worktree-register.ts';
import { WorktreeSets } from './worktree-sets.ts';
import { Worktrees } from './worktrees.ts';

/* A repository whose project ran in an environment that shows it at `/workspaces/repo`, and runs on the machine now. */
let snapshots: RepoSnapshots;
let repo: string;
let home: string;
let stopped: string[];

const INSIDE = '/workspaces/repo.worktrees/fix';
const FIX = insideOnlyFrom(projectKey('one'), ['workspaces', 'repo.worktrees', 'fix']);
const box: RememberedElsewhere = async (_repository, inside) => (inside === INSIDE ? { path: FIX, title: 'Dev container', isRemembered: true } : null);
const nowhere: RememberedElsewhere = async () => null;

function worktreesWith(remembered: RememberedElsewhere): Worktrees {
    const agents: WorktreeAgents = { in: () => [{ nodeId: 'agent', working: true, live: true }], stop: async (nodeId) => void stopped.push(nodeId) };
    const worktrees = new Worktrees(home, agents, () => 1);

    worktrees.provideInside({
        rootsOf: () => [],
        listed: async () => new Map(),
        remembered,
        sharesEnvironment: () => false,
        writesTo: () => true
    });

    return worktrees;
}

function admin(name: string): string {
    return join(repo, '.git', 'worktrees', name);
}

/* Has git know a worktree by its path in the environment, as when it was made there. */
async function madeInside(name: string, path: string): Promise<void> {
    await writeFile(join(admin(name), 'gitdir'), `${path}/.git\n`);
}

beforeAll(async () => {
    snapshots = await repoSnapshots('ruimte-git-places');
    repo = join(snapshots.root, 'repo');
    home = join(snapshots.root, 'home');
    await initRepo(repo, { 'README.md': 'hi' });
    await snapshots.take('main');
});

afterAll(async () => {
    await snapshots.dispose();
});

beforeEach(async () => {
    forgetBase();
    stopped = [];
    await snapshots.restore('main');
});

describe('a worktree that exists only in the environment a project ran in', () => {
    beforeEach(async () => {
        const made = await new Worktrees(home, NO_WORKTREE_AGENTS, () => 1).add(repo, 'fix');

        await rm(made.worktree.path, { recursive: true });
        await madeInside('fix', INSIDE);

        // The register has it by the path it goes by here.
        const register = worktreesWith(nowhere).registerOf(repo);
        const [record] = (await register.read()).values();

        await register.delete(made.worktree.path);
        await register.put(FIX, record!);
    });

    test('is listed once, neither missing nor without work', async () => {
        const [fix, ...others] = await worktreesWith(box).list(repo, { inspect: true });

        expect(others).toEqual([]);
        expect(fix).toMatchObject({ path: FIX, branch: 'fix', madeAt: 1 });
        expect(fix?.missing).toBeUndefined();
        expect(fix?.work).toBeUndefined();
    });

    test('is hidden as well when git wrote it down by the path of an environment that shows it elsewhere', async () => {
        await madeInside('fix', '/srv/repo.worktrees/fix');

        const [fix, ...others] = await worktreesWith(box).list(repo);

        expect(others).toEqual([]);
        expect(fix).toMatchObject({ path: FIX, branch: 'fix', madeAt: 1 });
        expect(fix?.missing).toBeUndefined();
        await expect(worktreesWith(box).remove(repo, FIX, { force: true })).rejects.toMatchObject({ code: 'worktree-elsewhere' });
    });

    test('is not removed, merged into or opened, and stops no agent, whatever force says', async () => {
        const worktrees = worktreesWith(box);
        const refused = { code: 'worktree-elsewhere', message: expect.stringContaining('is inside Dev container') };

        for (const path of [FIX, INSIDE]) {
            await expect(worktrees.remove(repo, path)).rejects.toMatchObject(refused);
            await expect(worktrees.remove(repo, path, { force: true, stopAgent: true })).rejects.toMatchObject(refused);
        }
        await expect(worktrees.add(repo, 'fix')).rejects.toMatchObject(refused);
        expect(stopped).toEqual([]);
        expect(await readdir(join(repo, '.git', 'worktrees'))).toEqual(['fix']);
        expect(await gitIn(repo, ['branch', '--list', 'fix'])).toContain('fix');
    });

    test.each([true, false])('is not pruned with one whose folder is gone (locked: %p)', async (locked) => {
        const worktrees = worktreesWith(box);

        if (!locked) {
            await gitIn(repo, ['worktree', 'unlock', INSIDE]);
        }
        const { worktree } = await new Worktrees(home, NO_WORKTREE_AGENTS, () => 1).add(repo, 'gone');

        await rm(worktree.path, { recursive: true });
        // A git that cannot remove it by its path, where pruning is what is left.
        const { runGit } = runner;
        const running = spyOn(runner, 'runGit').mockImplementation(async (args, ...rest) =>
            args.includes('worktree') && args.includes('remove') ? { code: 128, stdout: '', stderr: 'fatal: validation failed' } : await runGit(args, ...rest)
        );

        try {
            const removing = worktrees.remove(repo, worktree.path, { force: true, stopAgent: true });

            // Without its lock the prune would take it along.
            await (locked ? removing : expect(removing).rejects.toThrow('validation failed'));
        } finally {
            running.mockRestore();
        }
        expect((await readdir(join(repo, '.git', 'worktrees'))).sort()).toEqual(locked ? ['fix'] : ['fix', 'gone']);
    });

    test('is removed as missing once no environment has it any more', async () => {
        const worktrees = worktreesWith(nowhere);

        expect(await worktrees.list(repo)).toMatchObject([{ path: FIX, missing: true }]);
        await worktrees.remove(repo, FIX, { stopAgent: true });
        expect(await worktrees.list(repo)).toEqual([]);
        expect(await gitIn(repo, ['branch', '--list', 'fix'])).toBe('');
    });

    test('keeps the set it is a member of, before anyone in it is stopped', async () => {
        const worktrees = worktreesWith(box);
        const agents: WorktreeAgents = { in: () => [{ nodeId: 'agent', working: false, live: true }], stop: async (nodeId) => void stopped.push(nodeId) };
        const sets = new WorktreeSets(worktrees, agents);
        const path = join(home, 'worktrees', 'set', 'repo');
        const member = { path: FIX, main: repo, label: 'repo' };

        await worktrees.sets.put(path, { folder: repo, branch: 'fix', members: [member], skipped: [], madeAt: 1 });
        expect((await sets.list(repo))[0]?.members).toEqual([member]);
        await expect(sets.remove(repo, path, { force: true, stopAgent: true })).rejects.toMatchObject({ code: 'worktree-elsewhere' });
        expect(stopped).toEqual([]);
        expect(await sets.list(repo)).toHaveLength(1);
    });
});

test('a folder that lost its `.git` refuses its removal before an agent in it is stopped', async () => {
    const worktrees = worktreesWith(nowhere);
    const { path } = (await worktrees.add(repo, 'side')).worktree;

    await rm(join(path, '.git'));
    await expect(worktrees.remove(repo, path, { force: true, stopAgent: true })).rejects.toMatchObject({
        code: 'worktree-refused',
        message: expect.stringContaining(path)
    });
    expect(stopped).toEqual([]);
});

test('a worktree made in the environment in a folder of the machine is hidden where it stands here, and only the very same one', async () => {
    const path = join(repo, '.worktrees', 'side');

    await gitIn(repo, ['worktree', 'add', '-b', 'side', path]);
    await madeInside('side', '/workspaces/repo/.worktrees/side');
    await writeFile(join(path, '.git'), 'gitdir: /workspaces/repo/.git/worktrees/side\n');

    const worktrees = worktreesWith(nowhere);
    const [side, ...others] = await worktrees.list(repo, { inspect: true });

    expect(others).toEqual([]);
    expect(side).toMatchObject({ path, branch: 'side' });
    expect(side?.missing).toBeUndefined();
    await expect(worktrees.remove(repo, path, { force: true })).rejects.toThrow(`on this machine at ${path}`);
    expect(await readFile(join(path, 'README.md'), 'utf8')).toBe('hi');

    // Another worktree in that place is none of git's entry.
    await writeFile(join(path, '.git'), 'gitdir: /workspaces/repo/.git/worktrees/other\n');
    expect(await worktrees.list(repo)).toMatchObject([{ path: '/workspaces/repo/.worktrees/side', missing: true }]);
});

test('git may list any number it does not find: only so many are looked for, those of the register first, and the rest are hidden', async () => {
    const asked: string[] = [];
    const entry = (path: string): Listed => ({ path, printed: path, branch: null, head: null, lock: null, prunable: true, unanswered: false });
    const made = Array.from({ length: 2000 }, (_, index) => entry(`/made/up/${index}`));
    const deep = entry(`/${Array.from({ length: 40 }, (_, index) => `d${index}`).join('/')}`);
    const own = entry('/workspaces/repo.worktrees/own');
    const located = async (entries: Listed[]): Promise<LocatedWorktree[]> =>
        await locateWorktrees(
            {
                main: repo,
                records: new Map([[own.path, { branch: 'own', repo, madeAt: 1 } as unknown as WorktreeRecord]]),
                remembered: async (_repository, inside) => {
                    asked.push(inside);

                    return null;
                },
                sharesEnvironment: () => false
            },
            entries
        );
    const all = await located([...made, own]);

    expect(new Set(asked).size).toBe(100);
    expect(all.at(-1)?.standing).toEqual({ kind: 'missing' });
    expect(all.filter(({ standing }) => standing.kind === 'missing')).toHaveLength(100);
    expect(all.filter(({ standing }) => standing.kind === 'hidden')).toHaveLength(1901);
    // One the register may have by its name only comes after the limit of what is matched, so it is not told as missing.
    expect((await located([...made, entry('/moved/own')])).at(-1)).toMatchObject({ standing: { kind: 'hidden' }, key: null });
    expect(await located([entry('/moved/own')])).toMatchObject([{ standing: { kind: 'missing' }, key: own.path }]);
    // Not every place it may stand was tried.
    expect((await located([deep]))[0]?.standing.kind).toBe('hidden');
});
