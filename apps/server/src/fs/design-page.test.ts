import { afterEach, beforeEach, expect, test } from 'bun:test';
import { rmSync, symlinkSync } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { freeAgentDesignFolder } from '../agent-calls/design-agent.ts';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { assembleDesignPage } from './design-page.ts';

const newHome = tempHomes('ruimte-design-page-');

let project: string;
let design: string;
let elsewhere: string;
// Runs the moment a file of Ruimte is about to be read, which is after the page was judged.
let onRead: () => void;
let stop: () => void;

beforeEach(async () => {
    const home = await realpath(await newHome());
    project = join(home, 'app');
    design = join(project, '.ruimte', 'designs', 'shop');
    elsewhere = join(home, 'elsewhere');
    await mkdir(design, { recursive: true });
    await mkdir(elsewhere);
    await writeFile(join(design, 'index.html'), '<p>ours</p>');
    await writeFile(join(elsewhere, 'index.html'), '<p>theirs</p>');
    onRead = () => undefined;
    stop = provideInsideFolders({
        folders: () => {
            onRead();

            return [project];
        },
        worktreeFolders: () => []
    });
});

afterEach(() => {
    stop();
});

test.each([
    ['the page', () => join(design, 'index.html'), () => join(elsewhere, 'index.html')],
    ['its folder', () => design, () => elsewhere]
])('reads no file of the machine through a link a process inside puts in place of %s after it was judged', async (_name, path, target) => {
    expect(await assembleDesignPage(project, { folder: design, file: 'index.html' })).toContain('ours');
    onRead = () => {
        rmSync(path(), { recursive: true, force: true });
        symlinkSync(target(), path());
    };

    await expect(assembleDesignPage(project, { folder: design, file: 'index.html' })).rejects.toMatchObject({ code: 'project-invalid' });
});

test('lists no folder of the machine as the designs of a project that runs inside', async () => {
    expect(await freeAgentDesignFolder(project, [], [], 'shop')).toBe('.ruimte/private/designs/shop-2');
    rmSync(join(project, '.ruimte', 'designs'), { recursive: true });
    symlinkSync(elsewhere, join(project, '.ruimte', 'designs'));

    await expect(freeAgentDesignFolder(project, [], [], 'shop')).rejects.toMatchObject({ code: 'project-invalid' });
});
