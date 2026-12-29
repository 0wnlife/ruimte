import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectKey } from '../disk/place-key.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { cloneRepository, isRemoteUrl } from './clone.ts';
import { gitExecutorOn, onGit, onMachine } from './executor.ts';
import type { streamCommand } from './run.ts';

let parent: string;
let progress: string[];

const newHome = tempHomes('ruimte-clone-');

beforeEach(async () => {
    parent = await newHome();
    progress = [];
});

/* A git that makes the folder it was asked for, writes a line, and ends with `code`. */
function fakeGit(code: number, asked: string[][] = []): typeof streamCommand {
    return async (_command, args, cwd, options = {}) => {
        asked.push(args);
        await mkdir(join(cwd, args.at(-1)!, '.git'), { recursive: true });
        options.onLine?.('Receiving objects:  50% (1/2)');
        return { code, stdout: '', stderr: code === 0 ? "Cloning into 'app'..." : 'fatal: repository not found' };
    };
}

const job = { hold: () => undefined, canceled: false };

function clone(path: string, run: typeof streamCommand, url = 'git@github.com:basmilius/app.git') {
    return onMachine(() => cloneRepository({ url, path, job, run, onProgress: (phase, line) => progress.push(`${phase}${line === '' ? '' : ` ${line}`}`) }));
}

/* What stands in the folder of the machine a program inside may lead a clone to. */
async function secrets(): Promise<string> {
    const folder = join(parent, 'secrets');

    await mkdir(join(folder, 'app'), { recursive: true });
    await writeFile(join(folder, 'key'), 'k');
    await writeFile(join(folder, 'app', 'key'), 'k');

    return folder;
}

describe.skipIf(process.platform === 'win32')('a clone that fails inside an environment', () => {
    /* A project folder of the machine shown inside, and a clone into it whose git does `meanwhile` and fails. */
    const cloneInside = (path: string, inside: FakeProjectFs, meanwhile: () => Promise<unknown>): Promise<unknown> => {
        const paths = new PathMap(projectKey('one'), [{ host: join(parent, 'work'), inside: '/w' }]);
        const run: typeof streamCommand = async () => {
            await meanwhile();

            return { code: 128, stdout: '', stderr: 'fatal: repository not found' };
        };

        return onGit(gitExecutorOn(new MountedFs(inside, { life: 1, paths, title: 'Dev container' })), () =>
            cloneRepository({ url: 'https://github.com/basmilius/app.git', path, job, run, onProgress: () => undefined })
        );
    };

    test('takes back what it left there, and an empty folder that was there stays', async () => {
        const inside = new FakeProjectFs().seed({ '/w/keep': '' });
        const path = join(parent, 'work', 'app');

        await expect(cloneInside(path, inside, async () => inside.seed({ '/w/app/.git/HEAD': '' }))).rejects.toThrow('repository not found');
        expect(inside.exists('/w/app')).toBe(false);

        await inside.mkdir('/w/app', { recursive: false });
        await expect(cloneInside(path, inside, async () => inside.seed({ '/w/app/.git/HEAD': '' }))).rejects.toThrow('repository not found');
        expect(await inside.names('/w/app')).toEqual([]);
    });

    test('deletes nothing of the machine through a link put in the place of its folder or of the one above', async () => {
        const elsewhere = await secrets();
        const app = join(parent, 'work', 'app');
        const inside = new FakeProjectFs().seed({ '/w/keep': '', '/w/sub/keep': '' });

        await mkdir(app, { recursive: true });
        await inside.mkdir('/w/app', { recursive: false });
        await expect(
            cloneInside(app, inside, async () => {
                await rm(app, { recursive: true });
                await symlink(elsewhere, app);
            })
        ).rejects.toThrow('repository not found');

        await mkdir(join(parent, 'work', 'sub'));
        await expect(
            cloneInside(join(parent, 'work', 'sub', 'app'), inside, async () => {
                await rm(join(parent, 'work', 'sub'), { recursive: true });
                await symlink(elsewhere, join(parent, 'work', 'sub'));
            })
        ).rejects.toThrow('repository not found');

        expect((await readdir(elsewhere)).sort()).toEqual(['app', 'key']);
        expect(await readdir(join(elsewhere, 'app'))).toEqual(['key']);
    });

    test('empties no folder a link leads to, and says what it could not take back', async () => {
        const inside = new FakeProjectFs().seed({ '/w/keep': '', '/etc/own/key': 'k' });
        const path = join(parent, 'work', 'app');

        await inside.mkdir('/w/app', { recursive: false });
        await expect(
            cloneInside(path, inside, async () => {
                await inside.delete('/w/app');
                inside.link('/w/app', '/etc/own');
            })
        ).rejects.toThrow('repository not found');
        expect(inside.text('/etc/own/key')).toBe('k');

        const gone = new FakeProjectFs().seed({ '/w/keep': '' });
        await expect(
            cloneInside(path, gone, async () => {
                gone.seed({ '/w/app/.git/HEAD': '' }).refuse('/w/app', 'ended');
            })
        ).rejects.toThrow(`repository not found (what it left at ${path} could not be removed`);
    });
});

describe('cloning a repository', () => {
    test('takes only the URL of a remote', () => {
        expect(
            ['https://github.com/basmilius/app.git', 'git@github.com:basmilius/app.git', 'ssh://git@host:22/app.git', 'git://host/app'].every(isRemoteUrl)
        ).toBe(true);
        expect(['/Users/bas/app', 'file:///tmp/app', 'ext::sh -c touch% /tmp/x', '--upload-pack=touch', '../app'].some(isRemoteUrl)).toBe(false);
    });

    test('clones into the named folder under its parent, with the progress as it runs', async () => {
        const asked: string[][] = [];
        const result = await clone(join(parent, 'app'), fakeGit(0, asked));
        expect(result.path).toBe(join(parent, 'app'));
        expect(asked).toEqual([['clone', '--progress', '--', 'git@github.com:basmilius/app.git', 'app']]);
        expect(progress).toEqual(['fetch', 'fetch Receiving objects:  50% (1/2)', `done Cloned into ${join(parent, 'app')}`]);
    });

    test('clones into a folder whose parent is a link to a folder', async () => {
        await mkdir(join(parent, 'volume'));
        await symlink(join(parent, 'volume'), join(parent, 'projects'));
        expect((await clone(join(parent, 'projects', 'app'), fakeGit(0))).path).toBe(join(parent, 'projects', 'app'));
        expect(await readdir(join(parent, 'volume'))).toEqual(['app']);
    });

    test('a clone that fails leaves no folder behind, and an empty folder that was there stays', async () => {
        await expect(clone(join(parent, 'app'), fakeGit(128))).rejects.toThrow('fatal: repository not found');
        expect(await readdir(parent)).toEqual([]);
        await mkdir(join(parent, 'kept'));
        await expect(clone(join(parent, 'kept'), fakeGit(128))).rejects.toThrow();
        expect(await readdir(parent)).toEqual(['kept']);
        expect(await readdir(join(parent, 'kept'))).toEqual([]);
    });

    test('a folder with something in it, a missing parent, a relative path or a local URL is refused before git runs', async () => {
        const asked: string[][] = [];
        await mkdir(join(parent, 'taken'));
        await writeFile(join(parent, 'taken', 'file'), '');
        await expect(clone(join(parent, 'taken'), fakeGit(0, asked))).rejects.toMatchObject({ code: 'clone-refused' });
        await expect(clone(join(parent, 'missing', 'app'), fakeGit(0, asked))).rejects.toMatchObject({ code: 'folder-missing' });
        await expect(clone('app', fakeGit(0, asked))).rejects.toMatchObject({ code: 'clone-refused' });
        await expect(clone(join(parent, 'app'), fakeGit(0, asked), '/tmp/elsewhere')).rejects.toMatchObject({ code: 'clone-refused' });
        expect(asked).toEqual([]);
    });

    test('a canceled clone says so and leaves nothing', async () => {
        const canceled = { hold: () => undefined, canceled: true };
        await expect(
            onMachine(() =>
                cloneRepository({
                    url: 'https://github.com/basmilius/app.git',
                    path: join(parent, 'app'),
                    job: canceled,
                    run: fakeGit(143),
                    onProgress: () => undefined
                })
            )
        ).rejects.toThrow('The clone was canceled.');
        expect(await readdir(parent)).toEqual([]);
    });
});
