import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { copyOutForDevice } from './inside-files.ts';
import { INSIDE_PROJECT, workOn } from './inside-test-helpers.ts';

const WORKTREE = '/workspaces/atlas.worktrees/fix';

function at(path: string): string {
    return insideOnlyFrom(projectKey(INSIDE_PROJECT), path.split('/').filter(Boolean))!;
}

let temp: string;

beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'ruimte-device-inside-'));
});

afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
});

describe('a file of a worktree that exists only inside, for a device of the machine', () => {
    test('is copied to a temporary folder of the machine under its own name, gone once removed', async () => {
        const { fs } = workOn(new FakeProjectFs().seed({ [`${WORKTREE}/build/app-debug.apk`]: 'APK' }));

        const copy = await copyOutForDevice(fs, at(`${WORKTREE}/build/app-debug.apk`), temp);

        expect(copy.path.startsWith(temp)).toBe(true);
        expect(basename(copy.path)).toBe('app-debug.apk');
        expect(await readFile(copy.path, 'utf8')).toBe('APK');

        await copy.remove();
        expect(await readdir(temp)).toEqual([]);
    });

    test('an app bundle comes over as a folder with every file in it', async () => {
        const { fs } = workOn(new FakeProjectFs().seed({ [`${WORKTREE}/Atlas.app/Atlas`]: 'binary', [`${WORKTREE}/Atlas.app/Assets/icon.png`]: 'png' }));

        const copy = await copyOutForDevice(fs, at(`${WORKTREE}/Atlas.app`), temp);

        expect(await readFile(join(copy.path, 'Atlas'), 'utf8')).toBe('binary');
        expect(await readFile(join(copy.path, 'Assets', 'icon.png'), 'utf8')).toBe('png');
        expect((await stat(copy.path)).isDirectory()).toBe(true);
        await copy.remove();
    });
});
