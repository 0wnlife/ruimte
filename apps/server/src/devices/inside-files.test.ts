import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDevicePath } from '../agent-calls/project-paths.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { copyOutForDevice } from './inside-files.ts';
import { INSIDE_LOCATION } from './inside-test-helpers.ts';

const FOLDER = '/workspaces/atlas';
const NO_WORKTREES = async (): Promise<string[]> => [];

let temp: string;

beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'ruimte-device-inside-'));
});

afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
});

describe('a file an agent hands a device from a project inside an environment', () => {
    test('is judged inside and copied to a temporary folder of the machine under its own name, gone once removed', async () => {
        const fs = new FakeProjectFs({ place: placeInside(INSIDE_LOCATION) }).seed({ [`${FOLDER}/build/app-debug.apk`]: 'APK' });

        const real = await checkDevicePath(FOLDER, 'build/app-debug.apk', NO_WORKTREES, ['/tmp'], fs);
        const copy = await copyOutForDevice(fs, real, temp);

        expect(real).toBe(`${FOLDER}/build/app-debug.apk`);
        expect(copy.path.startsWith(temp)).toBe(true);
        expect(copy.path.endsWith('/app-debug.apk')).toBe(true);
        expect(await readFile(copy.path, 'utf8')).toBe('APK');

        await copy.remove();
        expect(await readdir(temp)).toEqual([]);
    });

    test('an app bundle comes over as a folder with every file in it', async () => {
        const fs = new FakeProjectFs({ place: placeInside(INSIDE_LOCATION) }).seed({
            [`${FOLDER}/build/Atlas.app/Atlas`]: 'binary',
            [`${FOLDER}/build/Atlas.app/Assets/icon.png`]: 'png'
        });

        const copy = await copyOutForDevice(fs, await checkDevicePath(FOLDER, `${FOLDER}/build/Atlas.app`, NO_WORKTREES, [], fs), temp);

        expect(await readFile(join(copy.path, 'Atlas'), 'utf8')).toBe('binary');
        expect(await readFile(join(copy.path, 'Assets', 'icon.png'), 'utf8')).toBe('png');
        expect((await stat(copy.path)).isDirectory()).toBe(true);
        await copy.remove();
    });

    test('a path outside the project inside is refused, also one in the temporary folder there', async () => {
        const fs = new FakeProjectFs({ place: placeInside(INSIDE_LOCATION) }).seed({ '/tmp/shot.png': 'png', '/etc/passwd': 'x' });

        for (const path of ['/tmp/shot.png', '/etc/passwd', '../elsewhere.png']) {
            const refused = await checkDevicePath(FOLDER, path, NO_WORKTREES, ['/tmp'], fs).catch((e: unknown) => e);
            expect((refused as { code?: string }).code).toBe('device-path-refused');
        }
    });
});
