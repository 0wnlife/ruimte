import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { devicePrefixOf } from '../disk/copy-out.ts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { copyOutForDevice, copySharedForDevice } from './inside-files.ts';
import { INSIDE_FOLDER, INSIDE_PROJECT, INSIDE_SHOWN, workOn } from './inside-test-helpers.ts';

const WORKTREE = '/workspaces/atlas.worktrees/fix';
const PREFIX = devicePrefixOf('/ruimte-home');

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

        const copy = await copyOutForDevice(fs, at(`${WORKTREE}/build/app-debug.apk`), PREFIX, temp);

        expect(copy.path.startsWith(temp)).toBe(true);
        expect(basename(copy.path)).toBe('app-debug.apk');
        expect(await readFile(copy.path, 'utf8')).toBe('APK');

        await copy.remove();
        expect(await readdir(temp)).toEqual([]);
    });

    test('an app bundle comes over as a folder with every file in it', async () => {
        const { fs } = workOn(new FakeProjectFs().seed({ [`${WORKTREE}/Atlas.app/Atlas`]: 'binary', [`${WORKTREE}/Atlas.app/Assets/icon.png`]: 'png' }));

        const copy = await copyOutForDevice(fs, at(`${WORKTREE}/Atlas.app`), PREFIX, temp);

        expect(await readFile(join(copy.path, 'Atlas'), 'utf8')).toBe('binary');
        expect(await readFile(join(copy.path, 'Assets', 'icon.png'), 'utf8')).toBe('png');
        expect((await stat(copy.path)).isDirectory()).toBe(true);
        await copy.remove();
    });
});

describe('a file of a folder an environment shares with this machine, for a device of the machine', () => {
    const APK = `${INSIDE_FOLDER}/app.apk`;
    const open = async (): Promise<void> => undefined;

    test('is the one the environment has, whatever stands at its path here', async () => {
        const { fs } = workOn(new FakeProjectFs().seed({ [`${INSIDE_SHOWN}/app.apk`]: 'APK' }));

        const copy = await copySharedForDevice({ fs, path: APK }, open, PREFIX, temp);

        expect(basename(copy.path)).toBe('app.apk');
        expect(await readFile(copy.path, 'utf8')).toBe('APK');
        await copy.remove();
    });

    test('is refused once it became a link out of the project after it was judged, and leaves nothing behind', async () => {
        const guest = new FakeProjectFs().seed({ [`${INSIDE_SHOWN}/app.apk`]: 'APK' });
        const { fs } = workOn(guest);
        const judge = async (): Promise<void> => guest.refuse(`${INSIDE_SHOWN}/app.apk`, 'outside-root');

        await expect(copySharedForDevice({ fs, path: APK }, judge, PREFIX, temp)).rejects.toMatchObject({ code: 'outside-root' });
        expect(await readdir(temp)).toEqual([]);
    });

    test('is refused as a bundle that holds what this machine keeps for itself', async () => {
        const { fs } = workOn(new FakeProjectFs().seed({ [`${INSIDE_SHOWN}/Atlas.app/Atlas`]: 'binary', [`${INSIDE_SHOWN}/Atlas.app/home/local.key`]: 'KEY' }));
        const refuse = async (path: string): Promise<void> => {
            if (path === `${INSIDE_FOLDER}/Atlas.app/home`) {
                throw new Error('closed');
            }
        };

        await expect(copySharedForDevice({ fs, path: `${INSIDE_FOLDER}/Atlas.app` }, refuse, PREFIX, temp)).rejects.toThrow('closed');
        expect(await readdir(temp)).toEqual([]);

        const copy = await copySharedForDevice({ fs, path: `${INSIDE_FOLDER}/Atlas.app` }, open, PREFIX, temp);
        expect(await readFile(join(copy.path, 'Atlas'), 'utf8')).toBe('binary');
        await copy.remove();
    });

    test('is refused where a link in it leads to what this machine keeps for itself', async () => {
        const { fs } = workOn(
            new FakeProjectFs().seed({ [`${INSIDE_SHOWN}/home/local.key`]: 'KEY' }).link(`${INSIDE_SHOWN}/app.apk`, `${INSIDE_SHOWN}/home/local.key`)
        );
        const refuse = async (path: string): Promise<void> => {
            if (path === `${INSIDE_FOLDER}/home/local.key`) {
                throw new Error('closed');
            }
        };

        await expect(copySharedForDevice({ fs, path: APK }, refuse, PREFIX, temp)).rejects.toThrow('closed');
    });
});
