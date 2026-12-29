import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import { ifInside } from '../disk/machine-start.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { gitArgs } from '../testing/scripted-git.ts';
import { currentGit, gitExecutorOn, onGit } from './executor.ts';
import { folderService, inFolder, provideFolderPlaces } from './folder-place.ts';
import { ignoredPaths, readGit, repositoryRoot } from './machine.ts';
import { listRepos } from './repos.ts';

const said = (stdout: string, code = 0) => ({ code, stdout: new TextEncoder().encode(stdout), stderr: '' });

let root: string;
let app: string;
let inside: FakeProjectFs;
let mounted: MountedFs;
let answer: (args: readonly string[]) => ReturnType<typeof said>;
let forget: () => void;

/* `app` is shown inside at `/workspace`, `stopped` belongs to an environment that is not ready, and the rest is the machine's. */
beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-folder-place-')));
    app = join(root, 'app');
    await mkdir(app);
    answer = () => said('/workspace\n');
    inside = new FakeProjectFs({ place: { kind: 'environment', id: projectKey('app'), life: 1 }, spawn: (argv) => answer(gitArgs(argv)) }).seed({
        '/workspace/a.ts': ''
    });
    mounted = new MountedFs(inside, { life: 1, paths: new PathMap(projectKey('app'), [{ host: app, inside: '/workspace' }]), title: 'Box' });
    const lookups: Record<string, FsLookup> = {
        [app]: { kind: 'ready', fs: mounted },
        [join(root, 'stopped')]: { kind: 'not-ready', reason: 'Box is stopped' }
    };
    forget = provideFolderPlaces(async (folder) => lookups[folder] ?? { kind: 'ready', fs: hostFs });
});

afterEach(async () => {
    forget();
    await rm(root, { recursive: true, force: true });
});

describe('git for a folder of this machine', () => {
    test('runs inside the environment that can write it, on paths of this machine', async () => {
        expect(await repositoryRoot(app)).toBe(app);
        // Git ignores no file it tracks, so that is asked first.
        answer = ([command]) => said(command === 'check-ignore' ? 'a.ts\0' : '');
        expect(await ignoredPaths(['a.ts'], app)).toEqual(new Set(['a.ts']));
        expect(inside.ran.map(({ options }) => options.cwd)).toEqual(['/workspace', '/workspace', '/workspace']);
    });

    test('does not run at all while that is not ready, which whoever goes on without git can tell', async () => {
        const read = readGit(['status'], join(root, 'stopped'));

        await expect(read).rejects.toMatchObject({ code: 'runs-inside', message: 'Box is stopped' });
        expect(await readGit(['status'], join(root, 'stopped')).catch(ifInside('without'))).toBe('without');
    });

    test('runs here for any other folder, whatever place the caller is in', async () => {
        const fsOf = async () => currentGit().fs;

        expect(await onGit(gitExecutorOn(mounted), () => inFolder(join(root, 'other'), fsOf))).toBe(hostFs);
        forget();
        expect(await inFolder(app, fsOf)).toBe(hostFs);
    });

    test('says so when the repository is not shown inside, instead of finding none', async () => {
        const git = join(root, 'elsewhere', '.git', 'worktrees', 'app');
        await mkdir(git, { recursive: true });
        await writeFile(join(git, 'commondir'), '../..\n');
        await writeFile(join(app, '.git'), `gitdir: ${git}\n`);
        answer = () => said('', 128);

        await expect(repositoryRoot(app)).rejects.toThrow(`its repository is not there: ${join(root, 'elsewhere', '.git')} is not shared with Box.`);

        await rm(join(app, '.git'));
        expect(await repositoryRoot(app)).toBeNull();
    });

    test('says so when there is no git inside, instead of finding no repository', async () => {
        answer = () => {
            throw new ProjectFsError('not-started', 'git is not there');
        };
        expect(await repositoryRoot(app)).toBeNull();

        await mkdir(join(app, '.git'));
        await expect(repositoryRoot(app)).rejects.toMatchObject({ code: 'runs-inside', message: expect.stringContaining('Install git') });
    });
});

test('a repository added outside the project is looked at where its own work runs, and listed also while that is not ready', async () => {
    const other = join(root, 'other');
    const plain = join(root, 'plain');

    await Promise.all([mkdir(join(other, '.git'), { recursive: true }), mkdir(plain)]);
    answer = () => said('', 128);

    const { repos } = await onGit(gitExecutorOn(mounted), () => listRepos(app, [other, plain, join(root, 'stopped')]));

    expect(repos).toEqual([
        { path: other, label: 'other', kind: 'nested', outside: true },
        { path: join(root, 'stopped'), label: 'stopped', kind: 'nested', outside: true }
    ]);
});

test('a service has to say of every asynchronous method where it runs', () => {
    const service = { top: async (_folder: string) => 1, all: async () => 2, load: () => 3 };

    folderService(service, { byFolder: ['top'], onMachine: ['all'] });
    // @ts-expect-error `all` is not named.
    folderService(service, { byFolder: ['top'] });
    // @ts-expect-error `all` takes no folder to run by.
    folderService(service, { byFolder: ['top', 'all'] });
});

test('a service runs a method by the folder found in what it is asked, and one it names for the machine here', async () => {
    const service = folderService(
        { merge: async (_asked: { repo: string }) => currentGit().fs.place.kind, port: async (_folder: string) => currentGit().fs.place.kind },
        { byFolder: [], folderOf: { merge: ({ repo }) => repo }, onMachine: ['port'] }
    );

    expect([await service.merge({ repo: app }), await service.merge({ repo: root }), await service.port(app)]).toEqual(['mounted', 'machine', 'machine']);
});

test('a service runs the methods it names by their folder and the others here', async () => {
    const service = folderService(
        {
            top: async (_folder: string) => currentGit().fs.place.kind,
            load: () => currentGit().fs.place.kind,
            root: '/trees'
        },
        { byFolder: ['top'] }
    );

    expect([await service.top(app), await service.top(root), service.load(), service.root]).toEqual(['mounted', 'machine', 'machine', '/trees']);
});
