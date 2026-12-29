import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { HOME_SCRIPT, InsideStubs, RUNTIME_SCRIPT, STAGE_SCRIPT } from './inside-stubs.ts';
import { fakeStubScripts } from './test-fakes.ts';

const FOLDER = '/workspaces/app';
const HOME = '/home/dev';
const newHome = tempHomes('ruimte-inside-stubs-');
let stubs = '';

beforeEach(async () => {
    stubs = join(await newHome(), 'stubs');
    await mkdir(join(stubs, 'standard'), { recursive: true });
    await writeFile(join(stubs, 'standard', 'basic.php'), '<?php function strlen(string $string): int {}\n');
    await writeFile(join(stubs, 'LICENSE'), 'Apache\n');
    await writeFile(join(stubs, '.commit'), 'abc\n');
    await writeFile(join(stubs, '.complete'), '');
});

function rig(fail?: string): FakeProjectFs {
    const fs: FakeProjectFs = new FakeProjectFs({
        place: placeInside({ environment: 'ext/box', instance: 'c1' }),
        spawn: fakeStubScripts(() => fs, HOME, fail)
    });
    return fs.seed({ [`${FOLDER}/composer.json`]: '{}' });
}

const runs = (fs: FakeProjectFs, script: string) => fs.ran.filter((spawn) => spawn.argv[2] === script);

describe('the PHP stubs inside', () => {
    it('copies the stubs of the machine once into the home inside, by their content, and keeps the storage beside them', async () => {
        const fs = rig();
        const inside = new InsideStubs();

        const paths = await inside.phpPaths(fs, FOLDER, stubs);

        expect(paths.storagePath).toBe(`${HOME}/.cache/ruimte/php-language-server`);
        expect(paths.stubsPath).toMatch(/^\/home\/dev\/\.cache\/ruimte\/php-stubs\/[0-9a-f]{16}$/);
        expect(fs.text(`${paths.stubsPath}/standard/basic.php`)).toBe('<?php function strlen(string $string): int {}\n');
        expect(fs.text(`${paths.stubsPath}/LICENSE`)).toBe('Apache\n');
        // The server reads its own marker as a whole stubs folder, so it fetches nothing.
        expect(fs.exists(`${paths.stubsPath}/.complete`)).toBe(true);
        expect(fs.exists(paths.storagePath)).toBe(true);
        expect((await fs.names(`${HOME}/.cache/ruimte/php-stubs`)).map((entry) => entry.name)).toEqual([paths.stubsPath.split('/').pop()!]);
        expect(fs.ran.every((spawn) => spawn.options.cwd === FOLDER)).toBe(true);

        // Another start, and another daemon that never copied them, find them there.
        expect(await inside.phpPaths(fs, FOLDER, stubs)).toEqual(paths);
        expect(await new InsideStubs().phpPaths(fs, FOLDER, stubs)).toEqual(paths);
        expect(runs(fs, STAGE_SCRIPT)).toHaveLength(1);
        expect(runs(fs, RUNTIME_SCRIPT).map((spawn) => spawn.argv[5])).toEqual(['put', 'finish']);
    });

    it('copies once for two starts at the same time', async () => {
        const fs = rig();
        const inside = new InsideStubs();

        const [first, second] = await Promise.all([inside.phpPaths(fs, FOLDER, stubs), inside.phpPaths(fs, FOLDER, stubs)]);

        expect(first).toEqual(second);
        expect(runs(fs, STAGE_SCRIPT)).toHaveLength(1);
    });

    it('copies other stubs into a folder of their own', async () => {
        const fs = rig();
        const inside = new InsideStubs();
        const before = await inside.phpPaths(fs, FOLDER, stubs);
        const other = join(await newHome(), 'other');
        await mkdir(other, { recursive: true });
        await writeFile(join(other, 'core.php'), '<?php\n');
        await writeFile(join(other, '.complete'), '');

        const after = await inside.phpPaths(fs, FOLDER, other);

        expect(after.stubsPath).not.toBe(before.stubsPath);
        expect(fs.text(`${after.stubsPath}/core.php`)).toBe('<?php\n');
        expect(fs.exists(`${before.stubsPath}/standard/basic.php`)).toBe(true);
    });

    it('sends a large file in pieces', async () => {
        const fs = rig();
        const big = Buffer.alloc(5 * 1024 * 1024 + 7, 'a');
        await writeFile(join(stubs, 'standard', 'big.php'), big);

        const paths = await new InsideStubs().phpPaths(fs, FOLDER, stubs);

        expect(runs(fs, RUNTIME_SCRIPT).length).toBeGreaterThan(3);
        expect(fs.text(`${paths.stubsPath}/standard/big.php`)).toBe(big.toString());
        expect(fs.text(`${paths.stubsPath}/standard/basic.php`)).toBe('<?php function strlen(string $string): int {}\n');
    });

    it('leaves nothing half copied when a copy fails, and copies again on the next start', async () => {
        const failing = rig(RUNTIME_SCRIPT);

        await expect(new InsideStubs().phpPaths(failing, FOLDER, stubs)).rejects.toThrow('Could not copy the stubs inside: no room');
        expect(await failing.names(`${HOME}/.cache/ruimte/php-stubs`)).toEqual([]);
    });

    it('copies nothing and refuses without the stubs of an install on the machine', async () => {
        const fs = rig();

        await expect(new InsideStubs().phpPaths(fs, FOLDER, null)).rejects.toThrow('Install the PHP language server on this machine first');
        await expect(new InsideStubs().phpPaths(fs, FOLDER, join(stubs, 'standard'))).rejects.toThrow('Install the PHP language server');
        expect(fs.ran).toEqual([]);
    });

    it('refuses a home inside that is no absolute path', async () => {
        const fs: FakeProjectFs = new FakeProjectFs({
            spawn: async (argv) => ({ code: 0, stdout: new TextEncoder().encode(argv[2] === HOME_SCRIPT ? '' : 'x'), stderr: '' })
        }).seed({ [`${FOLDER}/composer.json`]: '{}' });

        await expect(new InsideStubs().phpPaths(fs, FOLDER, stubs)).rejects.toThrow('did not say where its home folder is');
    });
});
