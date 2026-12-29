import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fakeInsideProject, type FakeInsideProject } from '../fs/inside-lookup-test-helpers.ts';
import { AgentFiles } from './files.ts';

let root: string;
let app: FakeInsideProject;
let files: AgentFiles;

async function textOf(path: string): Promise<string> {
    const into = Buffer.alloc(64);

    return into.subarray(0, await files.read(path, into)).toString();
}

async function copies(): Promise<string[]> {
    return (await readdir(tmpdir())).filter((name) => name.startsWith('ruimte-agent-file-'));
}

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-agent-files-')));
    await mkdir(join(root, 'app'));
    await writeFile(join(root, 'app', 'notes.md'), 'on the machine');
    app = fakeInsideProject('app', join(root, 'app'), { '/workspaces/app.worktrees/fix/shot.txt': 'only inside', '/etc/secret': 'not the project' });
    files = new AgentFiles(join(root, 'app'), [join(root, 'app')]);
});

afterEach(async () => {
    app.stop();
    await rm(root, { recursive: true, force: true });
});

test('a file of a worktree that exists only inside is read, by its path there and by the one it goes by here', async () => {
    expect(await textOf('/workspaces/app.worktrees/fix/shot.txt')).toBe('only inside');
    expect(await textOf(app.at('/workspaces/app.worktrees/fix/shot.txt'))).toBe('only inside');
    expect(await textOf('/workspaces/app/notes.md')).toBe('on the machine');
});

test('it keeps its name, and its copy is gone once it is open', async () => {
    const before = await copies();
    const opened = await files.open(app.at('/workspaces/app.worktrees/fix/shot.txt'));

    try {
        expect(basename(opened.path)).toBe('shot.txt');
        expect(opened.size).toBe(11);

        // Windows keeps a file that is open.
        if (process.platform !== 'win32') {
            expect(await copies()).toEqual(before);
        }
    } finally {
        await opened.handle.close();
    }
});

test('a file inside that is none of the project stays refused', async () => {
    await expect(files.open(app.at('/etc/secret'))).rejects.toMatchObject({ code: 'path-outside-project' });
    await expect(files.open('/workspaces/app.worktrees/fix/gone.txt')).rejects.toMatchObject({ code: 'bad-path' });
});
