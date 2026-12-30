import { afterEach, expect, test } from 'bun:test';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { readOwnTextNow } from './own-files.ts';

const newHome = tempHomes('ruimte-own-pipe-');
let stop: () => void = () => undefined;

afterEach(() => stop());

test.skipIf(process.platform === 'win32').each([
    ['inside an environment', true],
    ['on the machine', false]
])('a pipe in the place of a file holds nobody up, for a project that runs %s', async (_, inside) => {
    const folder = await realpath(await newHome());
    const pipe = join(folder, '.ruimte', 'databases.json');
    await mkdir(join(folder, '.ruimte'));
    expect(await Bun.spawn(['mkfifo', pipe]).exited).toBe(0);
    stop = provideInsideFolders({ folders: () => (inside ? [folder] : []), worktreeFolders: () => [] });

    expect(readOwnTextNow(pipe)).toBeNull();
});
