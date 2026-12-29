import { beforeEach, describe, expect } from 'bun:test';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { test } from '../testing/machine-test.ts';
import { cloneRepository, isRemoteUrl } from './clone.ts';
import { gitExecutorOn, onGit } from './executor.ts';
import { type streamCommand } from './run.ts';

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
    return cloneRepository({ url, path, job, run, onProgress: (phase, line) => progress.push(`${phase}${line === '' ? '' : ` ${line}`}`) });
}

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
            cloneRepository({
                url: 'https://github.com/basmilius/app.git',
                path: join(parent, 'app'),
                job: canceled,
                run: fakeGit(143),
                onProgress: () => undefined
            })
        ).rejects.toThrow('The clone was canceled.');
        expect(await readdir(parent)).toEqual([]);
    });
});

describe('cloning inside an environment', () => {
    test('clones with git there, into a path there, and leaves nothing behind when it fails', async () => {
        const inside = new FakeProjectFs({ place: placeInside({ environment: 'ext/box', instance: 'one' }) }).seed({ '/workspaces/app/README.md': '' });
        const asked: Array<{ args: string[]; cwd: string; env?: Record<string, string> }> = [];
        const insideGit =
            (code: number): typeof streamCommand =>
            async (_command, args, cwd, options = {}) => {
                asked.push({ args, cwd, ...(options.env === undefined ? {} : { env: options.env }) });
                inside.seed({ [`${cwd}/${args.at(-1)}/.git/HEAD`]: 'ref: refs/heads/main' });
                return { code, stdout: '', stderr: code === 0 ? '' : 'fatal: repository not found' };
            };
        const run = (path: string, code: number) =>
            onGit(gitExecutorOn(inside), () =>
                cloneRepository({ url: 'https://github.com/basmilius/app.git', path, job, run: insideGit(code), onProgress: () => undefined })
            );

        expect(await run('/workspaces/app/vendor', 0)).toMatchObject({ path: '/workspaces/app/vendor' });
        expect(asked[0]).toEqual({
            args: ['clone', '--progress', '--', 'https://github.com/basmilius/app.git', 'vendor'],
            cwd: '/workspaces/app',
            env: { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }
        });
        expect(inside.exists('/workspaces/app/vendor/.git/HEAD')).toBe(true);

        await expect(run('/workspaces/app/other', 128)).rejects.toThrow('fatal: repository not found');
        expect(inside.exists('/workspaces/app/other')).toBe(false);
        await expect(run('/workspaces/app/vendor', 0)).rejects.toMatchObject({ code: 'clone-refused' });
        await expect(run('/workspaces/missing/app', 0)).rejects.toMatchObject({
            code: 'folder-missing',
            message: '/workspaces/missing is not a folder inside its environment'
        });
    });
});
