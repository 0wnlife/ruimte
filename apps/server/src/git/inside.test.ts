import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectFsError } from '../disk/fs-error.ts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import type { Mount } from '../environments/boot.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { FakeProjectFs, type FakeSpawn } from '../testing/fake-project-fs.ts';
import { answer, gitArgs, scriptedGit } from '../testing/scripted-git.ts';
import { folderKey } from './checkpoints.ts';
import { readConflict } from './conflict.ts';
import { gitExecutorOn, onGit, onMachine } from './executor.ts';
import { findCommits } from './find-commits.ts';
import { readMergeHooks } from './merge-hooks.ts';
import { removeRepoTree } from './repo-files.ts';
import { listRepos } from './repos.ts';
import { checkoutHost } from './worktree-host.ts';
import type { WorktreeAgents } from './worktree-merge.ts';
import { WorktreeSetRegister } from './worktree-set-register.ts';
import { WorktreeSets } from './worktree-sets.ts';
import { Worktrees, type WorktreesInside } from './worktrees.ts';

const NO_WORKTREE_AGENTS: WorktreeAgents = { in: () => [], stop: async () => undefined };

/* The environment of the project `one`, in one of its lives. */
function environment(spawn: FakeSpawn, life = 1): FakeProjectFs {
    return new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life }, spawn });
}

let home: string;

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ruimte-inside-'));
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('worktrees of a folder of the machine whose git runs inside', () => {
    const git = scriptedGit({
        'worktree list --porcelain': answer(
            'worktree /w/app\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/app/.worktrees/feature\nHEAD abc\nbranch refs/heads/feature\n\n'
        ),
        'rev-parse --show-toplevel': answer('/w/app\n'),
        'rev-parse --verify --quiet --end-of-options refs/heads/new': answer('', 1),
        'for-each-ref --format=%(refname:lstrip=2) refs/heads': answer('main\n'),
        'rev-parse --abbrev-ref HEAD': answer('main\n'),
        'rev-parse HEAD': answer('abc\n'),
        'config --get checkout.workers': answer('1\n'),
        'worktree add': answer()
    });
    const shown = (mounts: Mount[], spawn = git, files: Record<string, string> = {}) => {
        const inside = environment(spawn).seed({ '/w/app/README.md': 'hi', '/w/app/.worktrees/feature/a.ts': 'a', ...files });

        return { inside, executor: gitExecutorOn(new MountedFs(inside, { life: 1, paths: new PathMap(projectKey('one'), mounts), title: 'Dev container' })) };
    };
    const mounts: Mount[] = [{ host: '/srv/app', inside: '/w/app' }];

    test('says which worktrees are of agents only once git told, and none for a folder in no repository', async () => {
        const worktrees = new Worktrees(home, NO_WORKTREE_AGENTS);
        const asked = async (failure: string) => {
            const { executor } = shown(mounts, () => answer('', 128, failure));

            return await onGit(executor, () => worktrees.agentWorktrees('/srv/app'));
        };

        expect(await asked('fatal: not a git repository (or any of the parent directories): .git')).toBeNull();
        await expect(asked("fatal: detected dubious ownership in repository at '/w/app'")).rejects.toMatchObject({ code: 'git-failed' });
        await expect(asked('fatal: bad config line 1 in file .git/config')).rejects.toMatchObject({ code: 'git-failed' });
        const { executor } = shown(mounts, () => Promise.reject(new ProjectFsError('not-started', 'no git')));
        expect(await onGit(executor, () => worktrees.agentWorktrees('/srv/app'))).toBeNull();
    });

    const added = ({ ran }: FakeProjectFs): string | undefined =>
        ran
            .map(({ argv }) => gitArgs(argv))
            .find((args) => args[0] === 'worktree' && args[1] === 'add')
            ?.at(-2);

    test("go in the machine's worktree folder when the environment shows it", async () => {
        const app = join(home, 'app');
        const { inside, executor } = shown([
            { host: app, inside: '/w/app' },
            { host: join(home, 'worktrees'), inside: '/trees' }
        ]);
        const made = await onGit(executor, () => new Worktrees(home, NO_WORKTREE_AGENTS).add(app, 'new'));

        expect(made.worktree.path).toBe(join(home, 'worktrees', folderKey(app), 'new'));
        expect(added(inside)).toBe(`/trees/${folderKey(app)}/new`);
    });

    /* Where the worktrees of the project `one` go in an environment that shows only its folder. */
    const beside = (app: string): WorktreesInside => ({
        rootsOf: (project) => (project === projectKey('one') ? [{ repository: app, root: insideOnlyFrom(project, ['w', 'app.worktrees']) }] : []),
        listed: async () => [],
        gone: async () => [],
        taken: async () => false,
        remembered: async () => null,
        sharesEnvironment: () => false,
        writesTo: () => true
    });
    const worktreesOf = (inside: WorktreesInside): Worktrees => {
        const worktrees = new Worktrees(home, NO_WORKTREE_AGENTS);

        worktrees.provideInside(inside);

        return worktrees;
    };

    test('go beside the folder there when it does not, and never in the folder or on the machine', async () => {
        const app = join(home, 'app');
        const { inside, executor } = shown([{ host: app, inside: '/w/app' }]);
        const made = await onGit(executor, () => worktreesOf(beside(app)).add(app, 'new'));

        expect(made.worktree.path).toBe(insideOnlyFrom(projectKey('one'), ['w', 'app.worktrees', 'new']));
        expect(added(inside)).toBe('/w/app.worktrees/new');
        expect(inside.exists('/w/app.worktrees')).toBe(true);
        expect(await readdir(home)).toEqual(['worktrees']);
    });

    test('of a repository in the folder get a folder of their own there', async () => {
        const app = join(home, 'app');
        const { executor } = shown([{ host: app, inside: '/w/app' }]);
        const worktrees = worktreesOf(beside(app));
        const api = join(app, 'packages', 'api');

        expect(await onGit(executor, () => worktrees.roomFor(api))).toBe(insideOnlyFrom(projectKey('one'), ['w', 'app.worktrees', folderKey(api)]));
    });

    test('never go in the repository a project is a part of', async () => {
        const app = join(home, 'app');
        const packages = join(app, 'packages');
        const { executor } = shown([{ host: app, inside: '/w/app' }]);
        const worktrees = worktreesOf({
            ...beside(app),
            rootsOf: (project) => [{ repository: packages, root: join(app, 'packages.worktrees') }, ...beside(app).rootsOf(project)]
        });

        expect(await onGit(executor, () => worktrees.roomFor(packages))).toBe(insideOnlyFrom(projectKey('one'), ['w', 'app.worktrees', folderKey(packages)]));
    });

    test('go inside as well when the environment has only a copy of the folder of the machine', async () => {
        const app = join(home, 'app');
        const { executor } = shown([
            { host: app, inside: '/w/app' },
            { host: join(home, 'worktrees'), inside: '/trees', as: 'copy' }
        ]);

        expect(await onGit(executor, () => worktreesOf({ ...beside(app), writesTo: () => false }).roomFor(app))).toBe(
            insideOnlyFrom(projectKey('one'), ['w', 'app.worktrees'])
        );
    });

    test('made by another project of the same environment keep what is known of them', async () => {
        const app = join(home, 'app');
        const at = (id: string): string => insideOnlyFrom(projectKey(id), ['w', 'app.worktrees', 'fix']);
        const listed = scriptedGit({
            'worktree list --porcelain': answer(
                'worktree /w/app\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/app.worktrees/fix\nHEAD abc\nbranch refs/heads/fix\n\n'
            ),
            'rev-parse --show-toplevel': answer('/w/app\n')
        });
        const { executor } = shown([{ host: app, inside: '/w/app' }], listed, { '/w/app.worktrees/fix/a.ts': 'a' });
        const listWith = async (shared: boolean) => {
            const worktrees = worktreesOf({ ...beside(app), sharesEnvironment: () => shared });

            await onMachine(() =>
                worktrees
                    .registerOf(app)
                    .put(at('two'), { branch: 'other', from: { commit: 'abc' }, madeBy: 'verb', nodeId: 'node', branchMade: true, madeAt: 7 })
            );

            return await onGit(executor, () => worktrees.list(app));
        };

        expect(await listWith(true)).toMatchObject([{ path: at('one'), branch: 'fix', madeAt: 7, nodeId: 'node' }]);
        expect((await listWith(false))[0]).toEqual({ path: at('one'), branch: 'fix' });
    });

    test('are refused while nobody knows where they go inside, and none is made on the machine', async () => {
        const app = join(home, 'app');
        const { inside, executor } = shown([{ host: app, inside: '/w/app' }]);

        await expect(onGit(executor, () => new Worktrees(home, NO_WORKTREE_AGENTS).add(app, 'new'))).rejects.toThrow('no folder inside the environment');
        expect(added(inside)).toBeUndefined();
    });

    test('count wherever a person made them there, once git lists them', async () => {
        const app = join(home, 'app');
        const listed = scriptedGit({
            'worktree list --porcelain': answer(
                'worktree /w/app\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/worktree/a/b/fix\nHEAD abc\nbranch refs/heads/fix\n\n'
            ),
            'rev-parse --show-toplevel': answer('/w/app\n')
        });
        const { executor } = shown([{ host: app, inside: '/w/app' }], listed, { '/w/worktree/a/b/fix/a.ts': 'a' });
        const heard: string[] = [];
        const worktrees = worktreesOf({ ...beside(app), listed: async (_project, repository, paths) => (heard.push(repository, ...paths), []) });
        const host = checkoutHost(worktrees, new WorktreeSets(worktrees, NO_WORKTREE_AGENTS));
        const fix = insideOnlyFrom(projectKey('one'), ['w', 'worktree', 'a', 'b', 'fix']);

        expect(await onGit(executor, () => host.paths(app))).toEqual([fix]);
        // The repository first, then what git lists of it, the main checkout included.
        expect(heard.slice(0, 3)).toEqual([app, app, fix]);
        expect(await onGit(executor, () => worktrees.list(app))).toMatchObject([{ path: fix, branch: 'fix' }]);
    });

    /* Git inside that lists a worktree by a path it does not find there. */
    const prunable = (path: string) =>
        scriptedGit({
            'worktree list --porcelain': answer(
                `worktree /w/app\nHEAD abc\nbranch refs/heads/main\n\nworktree ${path}\nHEAD abc\nbranch refs/heads/fix\nprunable gitdir file points to non-existent location\n\n`
            ),
            'rev-parse --show-toplevel': answer('/w/app\n'),
            'rev-parse --path-format=absolute --git-common-dir': answer('/w/app/.git\n')
        });
    const commands = ({ ran }: FakeProjectFs): string[] => ran.map(({ argv }) => gitArgs(argv).slice(0, 2).join(' '));

    test('that stand on the machine only are listed once and never removed as missing', async () => {
        const app = join(home, 'app');
        const fix = join(home, 'worktrees', folderKey(app), 'fix');
        const { inside, executor } = shown([{ host: app, inside: '/w/app' }], prunable(fix));
        const worktrees = worktreesOf(beside(app));
        const refused = { code: 'worktree-elsewhere', message: expect.stringContaining(`on this machine at ${fix}`) };

        await mkdir(fix, { recursive: true });
        await writeFile(join(fix, '.git'), `gitdir: ${join(app, '.git', 'worktrees', 'fix')}\n`);
        await onMachine(() => worktrees.registerOf(app).put(fix, { branch: 'fix', from: { commit: 'abc' }, madeBy: 'client', branchMade: true, madeAt: 1 }));

        const listed = await onGit(executor, () => worktrees.list(app, { inspect: true }));

        expect(listed).toEqual([{ path: fix, branch: 'fix', from: { commit: 'abc' }, madeAt: 1 }]);
        for (const force of [false, true]) {
            await expect(onGit(executor, () => worktrees.remove(app, fix, { force }))).rejects.toMatchObject(refused);
        }
        expect(commands(inside)).not.toContain('worktree remove');
        expect(commands(inside)).not.toContain('worktree prune');

        // Also one a person made, which the register does not have.
        await onMachine(() => worktrees.registerOf(app).delete(fix));
        await mkdir(join(app, '.git', 'worktrees', 'fix'), { recursive: true });
        inside.seed({ '/w/app/.git/worktrees/fix/gitdir': `${fix}/.git\n` });
        expect(await onGit(executor, () => worktrees.list(app, { inspect: true }))).toEqual([{ path: fix, branch: 'fix' }]);
    });

    test('that stand in the environment the project ran in before are hidden in the next one', async () => {
        const app = join(home, 'app');
        const fix = insideOnlyFrom(projectKey('one'), ['w', 'app.worktrees', 'fix']);
        const { inside, executor } = shown([{ host: app, inside: '/w/app' }], prunable('/w/app.worktrees/fix'));
        const asked: unknown[] = [];
        const worktrees = worktreesOf({ ...beside(app), remembered: async (...args) => (asked.push(args), { path: fix, title: 'First box' }) });

        expect(await onGit(executor, () => worktrees.list(app, { inspect: true }))).toEqual([{ path: fix, branch: 'fix' }]);
        expect(asked[0]).toEqual([app, '/w/app.worktrees/fix', projectKey('one')]);
        await expect(onGit(executor, () => worktrees.remove(app, fix, { force: true }))).rejects.toThrow('inside First box');
        expect(commands(inside)).not.toContain('worktree remove');
    });

    test('that hold a mount of the machine are not removed through it', async () => {
        const app = join(home, 'app');
        const listed = scriptedGit({
            'worktree list --porcelain': answer(
                'worktree /w/app\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/app.worktrees/fix\nHEAD abc\nbranch refs/heads/fix\n\n'
            )
        });
        const mounts = [
            { host: app, inside: '/w/app' },
            { host: join(home, 'data'), inside: '/w/app.worktrees/fix/data' }
        ];
        const { inside, executor } = shown(mounts, listed, { '/w/app.worktrees/fix/data/notes.md': 'mine' });
        const fix = insideOnlyFrom(projectKey('one'), ['w', 'app.worktrees', 'fix']);

        await expect(onGit(executor, () => worktreesOf(beside(app)).remove(app, fix, { force: true }))).rejects.toThrow('a folder of this machine at data');
        await expect(onGit(executor, () => removeRepoTree(fix))).rejects.toThrow('a folder of this machine at data');
        expect(commands(inside)).not.toContain('worktree remove');
        expect(inside.text('/w/app.worktrees/fix/data/notes.md')).toBe('mine');
    });

    test('of two projects with one path inside stay apart', async () => {
        const worktrees = worktreesOf({
            rootsOf: () => [],
            listed: async () => [],
            gone: async () => [],
            taken: async () => false,
            remembered: async () => null,
            sharesEnvironment: () => false,
            writesTo: () => true
        });
        const listed = (id: string, branch: string) => {
            const git = scriptedGit({
                'worktree list --porcelain': answer(
                    `worktree /w/app\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/app.worktrees/fix\nHEAD abc\nbranch refs/heads/${branch}\n\n`
                ),
                'rev-parse --show-toplevel': answer('/w/app\n')
            });
            const inside = new FakeProjectFs({ place: { kind: 'environment', id: projectKey(id), life: 1 }, spawn: git }).seed({
                '/w/app/README.md': 'hi',
                '/w/app.worktrees/fix/a.ts': 'a'
            });
            const paths = new PathMap(projectKey(id), [{ host: join(home, id), inside: '/w/app' }]);

            return onGit(gitExecutorOn(new MountedFs(inside, { life: 1, paths, title: 'Dev container' })), () => worktrees.list(join(home, id)));
        };
        const fixOf = (id: string): string => insideOnlyFrom(projectKey(id), ['w', 'app.worktrees', 'fix']);

        expect(await listed('one', 'fix-one')).toMatchObject([{ path: fixOf('one'), branch: 'fix-one' }]);
        expect(await listed('two', 'fix-two')).toMatchObject([{ path: fixOf('two'), branch: 'fix-two' }]);
        expect(fixOf('one')).not.toBe(fixOf('two'));
    });

    test('count only while they are the same folder on both sides, not a link that leads elsewhere on the machine', async () => {
        const app = join(home, 'app');
        const feature = join(app, '.worktrees', 'feature');
        const { executor } = shown([{ host: app, inside: '/w/app' }]);
        const worktrees = new Worktrees(home, NO_WORKTREE_AGENTS);
        const host = checkoutHost(worktrees, new WorktreeSets(worktrees, NO_WORKTREE_AGENTS));

        await mkdir(feature, { recursive: true });
        await onMachine(() =>
            worktrees.registerOf(app).put(feature, { branch: 'feature', from: { commit: 'abc' }, madeBy: 'client', branchMade: true, madeAt: 1 })
        );
        expect(await onGit(executor, () => host.paths(app))).toEqual([feature]);

        await mkdir(join(home, 'secrets'));
        await rm(feature, { recursive: true });
        await symlink(join(home, 'secrets'), feature);
        expect(await onGit(executor, () => host.paths(app))).toEqual([]);
    });
});

describe('worktrees inside an environment', () => {
    const MAIN = 'worktree /work/app\nHEAD abc\nbranch refs/heads/main\n\n';
    const worktreesOf = (): Worktrees =>
        new Worktrees(
            home,
            NO_WORKTREE_AGENTS,
            () => 5,
            () => '/machine/worktrees'
        );

    test('are listed without their work and never removed as missing, in a folder the environment does not show', async () => {
        const listed = `${MAIN}worktree /elsewhere/feature\nHEAD def\nbranch refs/heads/feature\n\n`;
        const fs = environment(scriptedGit({ 'worktree list --porcelain': answer(listed), 'rev-parse --show-toplevel': answer('/work/app\n') })).seed({
            '/work/app/.git/HEAD': 'ref: refs/heads/main'
        });
        fs.refuse('/elsewhere/feature', 'outside-root');

        const [feature] = await onGit(gitExecutorOn(fs), () => worktreesOf().list('/work/app', { inspect: true }));

        expect(feature).toMatchObject({ path: '/elsewhere/feature', branch: 'feature' });
        expect(feature?.missing).toBeUndefined();
        expect(feature?.work).toBeUndefined();

        await expect(onGit(gitExecutorOn(fs), () => worktreesOf().remove('/work/app', '/elsewhere/feature'))).rejects.toMatchObject({
            code: 'worktree-elsewhere'
        });
        expect(fs.ran.map(({ argv }) => gitArgs(argv).slice(0, 2).join(' '))).not.toContain('worktree remove');
        expect(fs.ran.map(({ argv }) => gitArgs(argv).slice(0, 2).join(' '))).not.toContain('worktree prune');
    });
});

test('a worktree set inside an environment is known in its next life, and never on the machine or in another one', async () => {
    const at = (projectId: string, life: number) => gitExecutorOn(new FakeProjectFs({ place: { kind: 'environment', id: projectKey(projectId), life } }));
    const register = new WorktreeSetRegister(join(home, 'sets'));
    const record = { folder: '/work', branch: 'both', members: [], skipped: [], madeAt: 1 };

    await onGit(at('one', 1), () => register.put('/work/worktree/both', record));

    expect((await onGit(at('one', 2), () => register.holding('/work/worktree/both/app')))?.path).toBe('/work/worktree/both');
    expect(await onGit(at('two', 1), () => register.holding('/work/worktree/both/app'))).toBeNull();
});

describe('the repositories of a folder inside an environment', () => {
    const noRepository = scriptedGit({ 'rev-parse --show-toplevel': answer('', 128, 'fatal: not a git repository'), 'check-ignore': answer('', 128) });

    test('are found behind more folders than one listing holds', async () => {
        const files: Record<string, string> = {};

        for (let i = 0; i < 10_050; i++) {
            files[`/work/data-${i}/x`] = '';
        }
        files['/work/zebra/.git/HEAD'] = '';

        const { repos } = await onGit(gitExecutorOn(environment(noRepository).seed(files)), () => listRepos('/work'));

        expect(repos.map((repo) => repo.label)).toEqual(['zebra']);
    });

    test('are an error and not an empty list when the environment is gone', async () => {
        const fs = environment(noRepository).seed({ '/work/app/.git/HEAD': '' });
        fs.refuse('/work', 'ended');

        await expect(onGit(gitExecutorOn(fs), () => listRepos('/work'))).rejects.toMatchObject({ code: 'ended' });
    });
});

test('commits are not reported as missing when the environment is gone', async () => {
    const fs = environment(() => {
        throw new ProjectFsError('ended', 'the environment stopped');
    }).seed({ '/work/app/a': '' });

    await expect(onGit(gitExecutorOn(fs), () => findCommits('/work/app', undefined, ['abc1234']))).rejects.toMatchObject({ code: 'ended' });
});

describe('what a person decides on inside an environment', () => {
    const FOLDER = '/work/app';

    test('a merge whose hook the environment does not show is refused, not shown without the hook', async () => {
        const fs = environment(
            scriptedGit({ 'rev-parse --git-path hooks': answer('/etc/hooks\n'), config: answer('', 1), 'rev-parse --show-toplevel': answer(`${FOLDER}\n`) })
        ).seed({ [`${FOLDER}/a`]: '' });
        fs.refuse('/etc/hooks/pre-commit', 'outside-root');

        await expect(onGit(gitExecutorOn(fs), () => readMergeHooks([{ cwd: FOLDER, events: ['pre-commit'] }]))).rejects.toThrow('could not read the hook');
    });

    test('a conflicted file larger than one read still has a digest of all of it', async () => {
        const digestOf = async (last: string): Promise<string | undefined> => {
            const fs = environment(
                scriptedGit({
                    'rev-parse --show-toplevel': answer(`${FOLDER}\n`),
                    'ls-files': answer('100644 aaa 1\tbig\x00100644 bbb 2\tbig\x00100644 ccc 3\tbig\0'),
                    'cat-file': answer('x')
                })
            ).seed({ [`${FOLDER}/big`]: `${'a'.repeat(3 * 1024 * 1024)}${last}` });

            return (await onGit(gitExecutorOn(fs), () => readConflict(FOLDER, 'big'))).hash;
        };
        const first = await digestOf('1');

        expect(first).toMatch(/^[0-9a-f]{64}$/);
        expect(await digestOf('2')).not.toBe(first);
    });
});
