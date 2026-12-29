import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectFsError } from '../disk/fs-error.ts';
import { projectKey } from '../disk/place-key.ts';
import type { Mount } from '../environments/boot.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { FakeProjectFs, type FakeSpawn } from '../testing/fake-project-fs.ts';
import { answer, gitArgs, scriptedGit } from '../testing/scripted-git.ts';
import { folderKey } from './checkpoints.ts';
import { readConflict } from './conflict.ts';
import { gitExecutorOn, onGit, onMachine } from './executor.ts';
import { findCommits } from './find-commits.ts';
import { readMergeHooks } from './merge-hooks.ts';
import { listRepos } from './repos.ts';
import { checkoutHost } from './worktree-host.ts';
import type { WorktreeAgents } from './worktree-merge.ts';
import { WorktreeSetRegister } from './worktree-set-register.ts';
import { WorktreeSets } from './worktree-sets.ts';
import { Worktrees } from './worktrees.ts';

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
    const shown = (mounts: Mount[]) => {
        const inside = environment(git).seed({ '/w/app/README.md': 'hi', '/w/app/.worktrees/feature/a.ts': 'a' });

        return { inside, executor: gitExecutorOn(new MountedFs(inside, { id: projectKey('one'), life: 1, mounts, title: 'Dev container' })) };
    };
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

    test('go in the folder itself, out of sight of its git, when it does not', async () => {
        const app = join(home, 'app');
        const { inside, executor } = shown([{ host: app, inside: '/w/app' }]);
        const made = await onGit(executor, () => new Worktrees(home, NO_WORKTREE_AGENTS).add(app, 'new'));

        expect(made.worktree.path).toBe(join(app, '.worktrees', 'new'));
        expect(added(inside)).toBe('/w/app/.worktrees/new');
        expect(inside.text('/w/app/.worktrees/.gitignore')).toBe('*\n');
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
    const git = scriptedGit({
        'worktree list --porcelain': answer(MAIN),
        'rev-parse --show-toplevel': answer('/work/app\n'),
        'rev-parse --verify --quiet --end-of-options refs/heads/feature': answer('', 1),
        'for-each-ref --format=%(refname:lstrip=2) refs/heads': answer('main\n'),
        'rev-parse --abbrev-ref HEAD': answer('main\n'),
        'rev-parse HEAD': answer('abc\n'),
        // A number of its own, so the machine's processors do not show in the arguments.
        'config --get checkout.workers': answer('1\n'),
        'worktree add': answer()
    });
    const worktreesOf = (): Worktrees =>
        new Worktrees(
            home,
            NO_WORKTREE_AGENTS,
            () => 5,
            () => '/machine/worktrees'
        );

    test('go beside the repository there, and are still known once the environment is defined again', async () => {
        const fs = environment(git).seed({ '/work/app/README.md': 'hi' });
        const made = await onGit(gitExecutorOn(fs), () => worktreesOf().add('/work/app', 'feature'));

        expect(made.worktree.path).toBe('/work/worktree/app/feature');
        expect(made.worktree.from).toEqual({ branch: 'main', commit: 'abc' });
        expect(fs.exists('/work/worktree/app')).toBe(true);
        expect(fs.ran.map(({ argv }) => gitArgs(argv)).find((args) => args[0] === 'worktree' && args[1] === 'add')).toEqual([
            'worktree',
            'add',
            '-b',
            'feature',
            '/work/worktree/app/feature',
            'abc'
        ]);
        // The register is the machine's, apart from that of a repository of the same path on the machine.
        expect(await readdir(join(home, 'worktrees', 'inside'))).toHaveLength(1);

        const next = environment(git, 2).seed({ '/work/app/README.md': 'hi' });
        const known = await onGit(gitExecutorOn(next), () => worktreesOf().listedAndMade('/work/app'));

        expect(known.made).toEqual(['/work/worktree/app/feature']);
    });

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

        await expect(onGit(gitExecutorOn(fs), () => worktreesOf().remove('/work/app', '/elsewhere/feature'))).rejects.toMatchObject({ code: 'outside-root' });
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
