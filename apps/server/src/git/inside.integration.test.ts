import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnChatProcess } from '@adecore/agents/chat';
import { hostFs, type ProjectFs } from '../disk/project-fs.ts';
import { startGuestFs, type GuestFs } from '../environments/guest-client.ts';
import { GitActions } from './actions.ts';
import { BundleStore, fetchBundle, makeBundle } from './bundles.ts';
import { Checkpoints, folderKey } from './checkpoints.ts';
import { diffCheckout } from './diff.ts';
import { IdentityReader } from './identity.ts';
import { gitExecutorOn, onGit, type GitExecutor } from './run.ts';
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
        key: 'test/guest',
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
        const inside = <T>(work: () => Promise<T>): Promise<T> => onGit(git, work);

        test('reads the status of a change', async () => {
            await initRepo(repo, { 'one.txt': 'one\n' });
            git = gitExecutorOn(await placeOf(name));
            worktrees = new Worktrees(join(base, `${name}-home`), NO_WORKTREE_AGENTS);
            merges = new WorktreeMerge(worktrees, NO_WORKTREE_AGENTS);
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

        test('adds a worktree beside the repository and lists it', async () => {
            const { worktree: made } = await inside(() => worktrees.add(repo, 'feature'));
            worktree = made.path;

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
        });

        test('removes the worktree and its branch', async () => {
            const removed = await inside(() => worktrees.remove(repo, worktree));

            expect(removed.branchDeleted).toBe(true);
            expect(await inside(() => worktrees.list(repo))).toEqual([]);
        });

        test('reads which repository the checkout is', async () => {
            await gitIn(repo, ['remote', 'add', 'origin', 'https://someone:secret@example.com/app.git']);

            const { identities } = await inside(() => new IdentityReader().read([repo]));

            expect(identities[0]).toMatchObject({ path: repo, remoteUrl: 'https://example.com/app.git', branch: 'main' });
            expect((identities[0] as { rootCommits: string[] }).rootCommits).toHaveLength(1);
        });

        test('hands the files over as a bundle and takes it in again as a worktree', async () => {
            const store = new BundleStore(join(base, `${name}-bundles`));
            await writeFile(join(repo, 'four.txt'), 'four\n');
            const checkpoints = new Checkpoints(join(base, `${name}-checkpoints`), { stateWithin: async () => [] } as never);

            const made = await inside(() => makeBundle(store, checkpoints, { path: repo, from: 'files', haves: [], name: 'handoff' }, 'bundle-round-1'));
            const bytes = new Uint8Array(await readFile(store.pathOf('bundle-round-1')));
            await store.receive('bundle-round-1', 0, bytes, bytes.byteLength);
            const taken = await inside(() =>
                fetchBundle(store, worktrees, repo, { projectId: 'p1', bundleId: 'bundle-round-1', sha256: made.sha256, branch: 'handoff', into: 'worktree' })
            );

            expect(taken.commit).toBe(made.commit);
            expect((await gitIn(taken.path!, ['show', 'HEAD:four.txt'])).trim()).toBe('four');
            expect(await readdir(join(repo, '.git', 'ruimte-bundles')).catch(() => [])).toEqual([]);
            await inside(() => worktrees.remove(repo, taken.path!, { force: true }));
        });
    });
}
