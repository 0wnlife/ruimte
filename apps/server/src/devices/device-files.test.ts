import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { DeviceFiles } from './device-files.ts';
import { INSIDE_PROJECT, workOn } from './inside-test-helpers.ts';

const SHOWN = '/workspaces/atlas.worktrees/fix/app.apk';
const APK = insideOnlyFrom(projectKey(INSIDE_PROJECT), SHOWN.split('/').filter(Boolean))!;

function files(copy: (path: string) => Promise<null> = async () => null) {
    const held = new Set<string>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const handing = new DeviceFiles(
        { refuse: async () => undefined, copy },
        {
            devicePrefix: 'ruimte-device-file-own-',
            hold: (folder) => {
                held.add(folder);

                return () => {
                    held.delete(folder);
                    release();
                };
            }
        }
    );

    return { handing, held, released, inside: workOn(new FakeProjectFs().seed({ [SHOWN]: 'APK' })).fs };
}

describe('the files a device of this machine is handed', () => {
    test('are read where they are, or from a copy that is held until the action is done', async () => {
        const { handing, held, inside } = files();

        const handed = await handing.hand([
            { path: '/work/a.png', inside: null },
            { path: APK, inside }
        ]);
        const [own, copy] = handed.paths;

        expect(own).toBe('/work/a.png');
        expect(await readFile(copy!, 'utf8')).toBe('APK');
        expect([...held]).toEqual([dirname(copy!)]);
        expect(basename(dirname(copy!))).toStartWith('ruimte-device-file-own-');

        await handed.done();
        expect(existsSync(copy!)).toBe(false);
        expect(held.size).toBe(0);
    });

    test('stay past the action once something keeps them, until it lets go', async () => {
        const { handing, held, released, inside } = files();
        const handed = await handing.hand([{ path: APK, inside }]);

        const letGo = handed.keep();
        await handed.done();
        expect(existsSync(handed.paths[0]!)).toBe(true);
        expect(held.size).toBe(1);

        letGo();
        await released;
        expect(existsSync(handed.paths[0]!)).toBe(false);
        expect(held.size).toBe(0);
    });

    test('leave no copy behind when a later one cannot be made', async () => {
        const { handing, held, inside } = files(() => Promise.reject(new Error('closed')));

        await expect(
            handing.hand([
                { path: APK, inside },
                { path: '/work/closed.png', inside: null }
            ])
        ).rejects.toThrow('closed');
        expect(held.size).toBe(0);
    });
});
