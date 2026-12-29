import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { copyOut, type CopyOutRules } from './copy-out.ts';
import { insideOnlyFrom } from './inside-path.ts';
import { projectKey } from './place-key.ts';

const RULES: CopyOutRules = { maxBytes: 1024, maxEntries: 10, links: 'skip', refuse: (message) => new Error(message), prefix: 'ruimte-test-' };
const APP = resolve('/projects/app');
const SHARED = resolve('/projects/shared');
const WORKTREES = '/workspaces/app.worktrees';

let temp: string;
let guest: FakeProjectFs;
let fs: MountedFs;

function at(path: string): string {
    return insideOnlyFrom(projectKey('app'), path.split('/').filter(Boolean));
}

beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'ruimte-copy-out-'));
    guest = new FakeProjectFs()
        .seed({
            '/workspaces/app/home/local.key': 'the secret of the machine',
            '/workspaces/app/notes.md': 'of the project',
            [`${WORKTREES}/fix/notes.md`]: 'only inside',
            [`${WORKTREES}/fix/pkg/shared/home/local.key`]: 'the secret of the machine'
        })
        .link(`${WORKTREES}/fix/folder`, '/workspaces/app')
        .link(`${WORKTREES}/fix/file`, '/workspaces/app/home/local.key');
    fs = new MountedFs(guest, {
        life: 1,
        title: 'Box',
        paths: new PathMap(projectKey('app'), [
            { host: APP, inside: '/workspaces/app' },
            { host: SHARED, inside: `${WORKTREES}/fix/pkg/shared` }
        ])
    });
});

afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
});

describe('a copy out of an environment', () => {
    test('takes what exists only inside', async () => {
        const copy = await copyOut(fs, at(`${WORKTREES}/fix/notes.md`), temp, RULES);

        expect(await readFile(copy.path, 'utf8')).toBe('only inside');
    });

    test.each([
        ['a folder of the machine', join(APP)],
        ['a file of the machine', join(APP, 'home', 'local.key')],
        ['a link to such a folder', at(`${WORKTREES}/fix/folder`)],
        ['a link to such a file', at(`${WORKTREES}/fix/file`)],
        ['a folder inside that holds one', at(`${WORKTREES}/fix/pkg`)]
    ])('takes nothing of this machine along: %s', async (_what, path) => {
        await expect(copyOut(fs, path, temp, RULES)).rejects.toThrow('of this machine');
        expect(await readdir(temp)).toEqual([]);
    });
});
