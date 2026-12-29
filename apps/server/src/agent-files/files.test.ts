import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { READ_CHUNK } from '../disk/project-fs.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { AgentFiles } from './files.ts';

const root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-agent-files-')));

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
});

describe('the files of a caller whose project lives inside an environment', () => {
    test('are read there, held to the project and its worktrees, and its own folders stay on the machine', async () => {
        const own = join(root, 'chat');
        await mkdir(own, { recursive: true });
        await writeFile(join(own, 'notes.md'), 'mine');
        // The same path as the project inside, which on the machine is another folder.
        await mkdir(join(root, 'workspaces', 'app'), { recursive: true });
        await writeFile(join(root, 'workspaces', 'app', 'README.md'), 'not the one inside');
        const inside = new FakeProjectFs({ place: placeInside({ environment: 'test/box', instance: 'one' }) }).seed({
            '/workspaces/app/README.md': 'inside readme',
            '/workspaces/worktree/app/agent/out.txt': 'from the worktree',
            '/etc/passwd': 'root:x:0:0'
        });
        const files = await AgentFiles.inside(inside, '/workspaces/app', ['/workspaces/worktree/app/agent'], [own]);
        const into = Buffer.alloc(32);
        const text = async (path: string) => into.subarray(0, await files.read(path, into)).toString();

        expect(await text(join(own, 'notes.md'))).toBe('mine');
        expect(await text('README.md')).toBe('inside readme');
        expect(await text('/workspaces/app/README.md')).toBe('inside readme');
        expect(await text('/workspaces/worktree/app/agent/out.txt')).toBe('from the worktree');
        await expect(files.read('/etc/passwd', into)).rejects.toMatchObject({ code: 'path-outside' });
        await expect(files.read('missing.md', into)).rejects.toMatchObject({ code: 'bad-path' });
        await expect(files.read('/workspaces/app', into)).rejects.toMatchObject({ code: 'bad-path' });
        expect(await files.images().size('README.md')).toBe('inside readme'.length);
        await expect(files.images().size('/etc/passwd')).rejects.toMatchObject({ code: 'EACCES' });
    });

    test('an opened file reads from any position in pieces, larger than one read of the port', async () => {
        const big = new Uint8Array(READ_CHUNK + 10).map((_, i) => i % 251);
        const inside = new FakeProjectFs({ place: placeInside({ environment: 'test/box', instance: 'one' }) }).seed({ '/w/app/big.bin': big });
        const files = await AgentFiles.inside(inside, '/w/app', [], []);
        const file = await files.open('big.bin');
        const into = Buffer.alloc(READ_CHUNK + 20);

        expect(file.size).toBe(big.length);
        expect(await file.read(into)).toBe(big.length);
        expect(into.subarray(0, big.length).equals(Buffer.from(big))).toBe(true);
        expect(await file.read(into.subarray(0, 4), READ_CHUNK + 8)).toBe(2);
        await file.close();
    });
});
