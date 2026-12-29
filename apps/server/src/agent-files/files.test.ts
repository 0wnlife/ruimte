import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFiles } from './files.ts';

const root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-agent-files-')));

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
});

describe('the files of a caller whose project lives inside an environment', () => {
    test('are only its own folders on the machine, and a path there is refused with the reason', async () => {
        const own = join(root, 'chat');
        const project = join(root, 'workspaces', 'app');
        await mkdir(own, { recursive: true });
        await mkdir(project, { recursive: true });
        await writeFile(join(own, 'notes.md'), 'mine');
        // The same path as the project inside, which on the machine is another folder.
        await writeFile(join(project, 'README.md'), 'not the one inside');
        const files = await AgentFiles.machineOnly([own]);
        const into = Buffer.alloc(16);

        expect(into.subarray(0, await files.read(join(own, 'notes.md'), into)).toString()).toBe('mine');
        await expect(files.read(join(project, 'README.md'), into)).rejects.toMatchObject({ code: 'files-inside-environment' });
        await expect(files.read('README.md', into)).rejects.toMatchObject({ code: 'files-inside-environment' });
        await expect(files.images().size(join(project, 'README.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
});
