import { afterAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WatchSeams } from '@adecore/agents';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { createHostFs, hostFs, ProjectFsError, READ_CHUNK, readAll, WATCH_COALESCE_MS } from './project-fs.ts';

const folder = await mkdtemp(join(tmpdir(), 'ruimte-project-fs-'));

afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
});

async function codeOf(work: Promise<unknown>): Promise<string> {
    const error = await work.then(
        () => null,
        (e: unknown) => e
    );

    return error instanceof ProjectFsError ? error.code : `not a ProjectFsError: ${String(error)}`;
}

test('reads at most one chunk from an offset, and readAll joins the chunks', async () => {
    const path = join(folder, 'big.bin');
    const bytes = new Uint8Array(READ_CHUNK + 10).map((_, i) => i % 251);

    await writeFile(path, bytes);

    expect((await hostFs.read(path)).length).toBe(READ_CHUNK);
    expect([...(await hostFs.read(path, { offset: READ_CHUNK }))]).toEqual([...bytes.subarray(READ_CHUNK)]);
    expect(Buffer.compare(await readAll(hostFs, path, 2 * READ_CHUNK), bytes)).toBe(0);
    expect(await codeOf(readAll(hostFs, path, 100))).toBe('failed');
});

test('writes atomically and keeps the mode of the file it replaces', async () => {
    const path = join(folder, 'atomic.txt');

    await hostFs.write(path, new TextEncoder().encode('one'), { atomic: true, mode: 0o600 });
    await hostFs.write(path, new TextEncoder().encode('two'), { atomic: true });

    expect(await readFile(path, 'utf8')).toBe('two');
    if (process.platform !== 'win32') {
        expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    expect((await hostFs.list(folder)).some((entry) => entry.name.includes('.ruimte-'))).toBe(false);
});

test('lists to a depth, leaving hidden names out when asked', async () => {
    const root = join(folder, 'tree');

    await mkdir(join(root, 'src', 'deep'), { recursive: true });
    await writeFile(join(root, 'src', 'a.ts'), 'a');
    await writeFile(join(root, 'src', 'deep', 'b.ts'), 'b');
    await writeFile(join(root, '.env'), 'x');

    expect((await hostFs.list(root)).map((entry) => entry.name).sort()).toEqual(['.env', 'src']);
    expect((await hostFs.list(root, { depth: 2, hidden: false })).map((entry) => entry.path).sort()).toEqual([
        join(root, 'src'),
        join(root, 'src', 'a.ts'),
        join(root, 'src', 'deep')
    ]);
    expect(await codeOf(hostFs.list(join(root, 'src', 'a.ts')))).toBe('not-a-directory');
});

test('a rename that may not replace refuses a taken name, for a file and a folder', async () => {
    const root = join(folder, 'rename');

    await mkdir(join(root, 'dir'), { recursive: true });
    await mkdir(join(root, 'taken-dir'));
    await writeFile(join(root, 'a'), 'a');
    await writeFile(join(root, 'b'), 'b');

    expect(await codeOf(hostFs.rename(join(root, 'a'), join(root, 'b'), { noReplace: true }))).toBe('exists');
    expect(await codeOf(hostFs.rename(join(root, 'dir'), join(root, 'taken-dir'), { noReplace: true }))).toBe('exists');
    await hostFs.rename(join(root, 'a'), join(root, 'c'), { noReplace: true });
    expect(await readFile(join(root, 'c'), 'utf8')).toBe('a');
    await hostFs.rename(join(root, 'c'), join(root, 'b'));
    expect(await readFile(join(root, 'b'), 'utf8')).toBe('a');
});

test('deletes a file or an empty folder, and a tree only by deleteTree', async () => {
    const root = join(folder, 'delete');

    await mkdir(join(root, 'full'), { recursive: true });
    await writeFile(join(root, 'full', 'x'), 'x');

    expect(await codeOf(hostFs.delete(join(root, 'full')))).toBe('exists');
    await hostFs.delete(join(root, 'full', 'x'));
    await hostFs.delete(join(root, 'full'));
    await hostFs.mkdir(join(root, 'a', 'b'), { recursive: true });
    await hostFs.deleteTree(join(root, 'a'));
    expect(await codeOf(hostFs.stat(join(root, 'a')))).toBe('not-found');
});

test.skipIf(process.platform === 'win32')('lstat sees a link where stat and realpath follow it', async () => {
    const link = join(folder, 'link');

    await writeFile(join(folder, 'target'), 'target');
    await symlink(join(folder, 'target'), link);

    expect((await hostFs.lstat(link)).kind).toBe('symlink');
    expect((await hostFs.stat(link)).kind).toBe('file');
    expect(await hostFs.realpath(link)).toBe(await hostFs.realpath(join(folder, 'target')));
});

test('a watch tells one burst of paths per window, and nothing after it stopped', () => {
    let listener: ((event: string, filename: string | null) => void) | null = null;
    let closed = false;
    const due: Array<() => unknown> = [];
    const seams: WatchSeams = {
        watch: (_path, _options, given) => {
            listener = given;

            return { on: () => undefined, close: () => (closed = true) };
        },
        schedule: (run, ms) => {
            expect(ms).toBe(WATCH_COALESCE_MS);
            due.push(run);

            return () => due.splice(due.indexOf(run), 1);
        }
    };
    const fs = createHostFs({ watch: seams, platform: 'linux' });
    const bursts: string[][] = [];
    const unwatch = fs.watch('/work', { recursive: true }, (paths) => bursts.push(paths));

    listener!('change', 'a.ts');
    listener!('change', 'a.ts');
    listener!('rename', 'src/b.ts');
    expect(due).toHaveLength(1);
    due.shift()!();
    expect(bursts).toEqual([['/work/a.ts', '/work/src/b.ts']]);

    listener!('change', null);
    unwatch();
    expect(due).toHaveLength(0);
    expect(closed).toBe(true);
    expect(bursts).toHaveLength(1);
});

test('the fake keeps files in memory and tells its watches where the change was made', async () => {
    const fs = new FakeProjectFs({ spawn: () => ({ code: 0, stdout: new TextEncoder().encode('ok'), stderr: '' }) }).seed({ '/work/app/a.ts': 'a' });
    const seen: string[][] = [];
    const unwatch = fs.watch('/work/app', { recursive: false }, (paths) => seen.push(paths));

    await fs.write('/work/app/b.ts', new TextEncoder().encode('b'), { atomic: true });
    await fs.mkdir('/work/app/deep/er', { recursive: true });
    await fs.rename('/work/app/a.ts', '/work/app/c.ts', { noReplace: true });
    expect(await codeOf(fs.rename('/work/app/b.ts', '/work/app/c.ts', { noReplace: true }))).toBe('exists');
    fs.touch('/elsewhere/x');
    unwatch();
    await fs.delete('/work/app/b.ts');

    expect(seen).toEqual([['/work/app/b.ts'], ['/work/app/a.ts', '/work/app/c.ts']]);
    expect(fs.text('/work/app/c.ts')).toBe('a');
    expect((await fs.list('/work/app', { depth: 2 })).map((entry) => entry.name)).toEqual(['c.ts', 'deep', 'er']);
    expect(new TextDecoder().decode((await fs.spawn(['git', 'status'], { cwd: '/work/app' })).stdout)).toBe('ok');
    expect(fs.spawned).toEqual([{ argv: ['git', 'status'], options: { cwd: '/work/app' } }]);
});
