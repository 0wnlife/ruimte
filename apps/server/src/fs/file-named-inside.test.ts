import { beforeEach, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { hostFs } from '../disk/host-fs.ts';
import { insideOnlyFrom, insideOwnerOf, readInsideOnly } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { fileNamedInside, type NameFile } from './file-named-inside.ts';
import { insidePlaces } from './inside-place.ts';

const FOLDER = resolve('/home/me/app');
const APP = { projectId: 'app', folder: FOLDER };
const FIX = '/workspaces/app.worktrees/fix';
const inside = (projectId: string, path: string): string => insideOnlyFrom(projectKey(projectId), path.slice(1).split('/'));

let guest: FakeProjectFs;
let lookup: FsLookup;
let name: NameFile;

beforeEach(() => {
    guest = new FakeProjectFs().seed({ [`${FIX}/a.ts`]: 'there', '/workspaces/app/b.ts': 'both', '/workspaces/secret/c.ts': 'no' });
    lookup = {
        kind: 'ready',
        fs: new MountedFs(guest, { id: projectKey('app'), life: 1, mounts: [{ host: FOLDER, inside: '/workspaces/app' }], title: 'Box' })
    };
    const work = {
        of: async () => lookup,
        ownerOf: (path: string) => ['app', 'twin'].find((id) => readInsideOnly(path)?.owner === insideOwnerOf(projectKey(id))) ?? null,
        worktreeRootsOf: (projectId: string) => [{ repository: FOLDER, root: inside(projectId, '/workspaces/app.worktrees') }]
    };
    name = fileNamedInside(work, insidePlaces({ work, folderOf: () => FOLDER, holdersOf: () => [] }));
});

test('a path as it is inside becomes the one of this machine, and is held to the project where it exists', async () => {
    expect(await name(APP, '/workspaces/app/b.ts')).toEqual({ path: join(FOLDER, 'b.ts'), judged: false });
    expect(await name(APP, `${FIX}/a.ts`)).toEqual({ path: inside('app', `${FIX}/a.ts`), judged: true });
    expect(await name(APP, inside('app', `${FIX}/a.ts`))).toEqual({ path: inside('app', `${FIX}/a.ts`), judged: true });
    // What is not there inside, or is no file, is left to the rules of the machine.
    expect(await name(APP, '/workspaces/app.worktrees/gone.ts')).toEqual({ path: '/workspaces/app.worktrees/gone.ts', judged: false });
    expect(await name(APP, FIX)).toEqual({ path: FIX, judged: false });
});

test('a path of the machine is as it was, without asking the environment', async () => {
    lookup = { kind: 'not-ready', reason: 'Box is stopped' };

    expect(await name(APP, 'src/a.ts')).toEqual({ path: 'src/a.ts', judged: false });
    expect(await name(APP, join(FOLDER, 'a.ts'))).toEqual({ path: join(FOLDER, 'a.ts'), judged: false });
});

test('a file outside the project and one of another project are refused', async () => {
    await expect(name(APP, '/workspaces/secret/c.ts')).rejects.toMatchObject({ code: 'outside-project' });
    await expect(name(APP, inside('twin', `${FIX}/a.ts`))).rejects.toMatchObject({ code: 'outside-project' });
});

test('an environment that is not ready or does not answer says so, never that the file is not there', async () => {
    guest.refuse(`${FIX}/a.ts`, 'timeout');
    await expect(name(APP, `${FIX}/a.ts`)).rejects.toMatchObject({ code: 'timeout' });
    lookup = { kind: 'not-ready', reason: 'Box is stopped' };
    await expect(name(APP, `${FIX}/a.ts`)).rejects.toMatchObject({ code: 'environment-not-ready', message: 'Box is stopped' });
});

test('a project that runs on this machine has no other spelling', async () => {
    lookup = { kind: 'ready', fs: hostFs };

    expect(await name(APP, `${FIX}/a.ts`)).toEqual({ path: `${FIX}/a.ts`, judged: false });
});
