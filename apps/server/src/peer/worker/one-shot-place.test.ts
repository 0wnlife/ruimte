import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, realpath, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { provideInsideFolders } from '../../disk/machine-start.ts';
import { tempHomes } from '../../temp-home-test-helpers.ts';
import { OneShotPlace } from './one-shot-place.ts';

const newHome = tempHomes('ruimte-one-shot-');
let home: string;

beforeEach(async () => {
    home = await newHome();
});

describe('where a one-shot run works', () => {
    test('a folder of the person stays the place it runs in', async () => {
        const place = new OneShotPlace(home, () => false);
        expect(await place.cwdFor('/work/project', null)).toBe('/work/project');
        await expect(stat(join(home, 'oneshot'))).rejects.toThrow();
    });

    test('a folder made from another machine gets an empty folder of the daemon instead', async () => {
        const place = new OneShotPlace(home, (path) => path.startsWith('/peer/'));
        expect(await place.cwdFor('/peer/task', null)).toBe(join(home, 'oneshot'));
        expect((await stat(join(home, 'oneshot'))).isDirectory()).toBe(true);
        // A second run finds the folder there already.
        expect(await place.cwdFor('/peer/task', null)).toBe(join(home, 'oneshot'));
        expect(await place.cwdFor('/work/project', null)).toBe('/work/project');
    });

    test('while a project is bound, a run starts in the real folder that was judged, and never in one written inside', async () => {
        const root = await realpath(home);
        const [app, other, link] = [join(root, 'app'), join(root, 'other'), join(root, 'link')];
        await mkdir(app);
        await mkdir(other);
        await symlink(other, link);
        const place = new OneShotPlace(home, () => false);
        const inside = provideInsideFolders({ folders: () => [app], worktreeFolders: () => [] });

        try {
            expect(await place.cwdFor(link, null)).toBe(other);
            expect(await place.cwdFor(app, null)).toBe(join(home, 'oneshot'));
        } finally {
            inside();
        }
    });
});
