import { afterAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WatchSeams } from '@adecore/agents';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { ProjectFsError } from './fs-error.ts';
import { createHostFs, hostFs } from './host-fs.ts';
import { MAX_LIST_ENTRIES, MAX_WATCH_PATHS, READ_CHUNK, readAll, WATCH_COALESCE_MS, withScratch, type FsBurst } from './project-fs.ts';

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
    expect(await codeOf(readAll(hostFs, path, 100))).toBe('too-large');
});

test('writes atomically and keeps the mode of the file it replaces', async () => {
    const path = join(folder, 'atomic.txt');

    await hostFs.write(path, new TextEncoder().encode('one'), { atomic: true, mode: 0o600 });
    await hostFs.write(path, new TextEncoder().encode('two'), { atomic: true });

    expect(await readFile(path, 'utf8')).toBe('two');
    if (process.platform !== 'win32') {
        expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    expect((await hostFs.list(folder)).entries.some((entry) => entry.name.includes('.ruimte-'))).toBe(false);
});

test('lists to a depth, leaving hidden names out when asked', async () => {
    const root = join(folder, 'tree');

    await mkdir(join(root, 'src', 'deep'), { recursive: true });
    await writeFile(join(root, 'src', 'a.ts'), 'a');
    await writeFile(join(root, 'src', 'deep', 'b.ts'), 'b');
    await writeFile(join(root, '.env'), 'x');

    expect((await hostFs.list(root)).entries.map((entry) => entry.name).sort()).toEqual(['.env', 'src']);
    expect((await hostFs.list(root, { depth: 2, hidden: false })).entries.map((entry) => entry.path).sort()).toEqual([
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

/* A platform watcher and its timer, both driven by the test. */
function manualWatch() {
    let change!: (event: string, filename: string | null) => void;
    let fail!: (error: Error) => void;
    let closed = false;
    const due: Array<() => unknown> = [];
    const seams: WatchSeams = {
        watch: (_path, _options, given) => {
            change = given;

            return { on: (_event, listener) => (fail = listener), close: () => (closed = true) };
        },
        schedule: (run, ms) => {
            expect(ms).toBe(WATCH_COALESCE_MS);
            due.push(run);

            return () => due.splice(due.indexOf(run), 1);
        }
    };

    return {
        fs: createHostFs({ watch: seams, platform: process.platform }),
        change: (event: string, filename: string | null) => change(event, filename),
        fail: (error: Error) => fail(error),
        due,
        isClosed: () => closed
    };
}

test('a watch tells one burst of changes per window with what became of each path, and nothing after it stopped', async () => {
    const root = join(folder, 'watched');
    const { fs, change, due, isClosed } = manualWatch();
    const bursts: FsBurst[] = [];
    const ends: ProjectFsError[] = [];

    await mkdir(root);
    await writeFile(join(root, 'new.ts'), 'new');

    const unwatch = fs.watch(root, { recursive: true }, { onChange: (burst) => bursts.push(burst), onEnd: (error) => ends.push(error) });

    change('change', 'a.ts');
    change('change', 'a.ts');
    change('rename', 'new.ts');
    change('rename', 'gone.ts');
    expect(due).toHaveLength(1);
    await due.shift()!();
    expect(bursts).toEqual([
        {
            kind: 'paths',
            changes: [
                { path: join(root, 'a.ts'), kind: 'changed' },
                { path: join(root, 'new.ts'), kind: 'created' },
                { path: join(root, 'gone.ts'), kind: 'removed' }
            ]
        }
    ]);

    change('change', null);
    unwatch();
    expect(due).toHaveLength(0);
    expect(isClosed()).toBe(true);
    expect(bursts).toHaveLength(1);
    expect(ends).toEqual([]);
});

test('a burst past the cap, or one the platform cannot name, says that anything may have changed', async () => {
    const { fs, change, due } = manualWatch();
    const bursts: FsBurst[] = [];
    const unwatch = fs.watch(folder, { recursive: true }, { onChange: (burst) => bursts.push(burst), onEnd: () => undefined });

    for (let i = 0; i <= MAX_WATCH_PATHS; i++) {
        change('change', `${i}.ts`);
    }
    await due.shift()!();
    change('change', null);
    await due.shift()!();
    unwatch();

    expect(bursts).toEqual([{ kind: 'overflow' }, { kind: 'overflow' }]);
});

test('a watch that breaks or loses its folder ends once, and tells its owner why', async () => {
    const broken = manualWatch();
    const ends: string[] = [];
    const listener = { onChange: () => undefined, onEnd: (error: ProjectFsError) => ends.push(error.code) };

    broken.fs.watch(folder, { recursive: true }, listener);
    broken.fail(Object.assign(new Error('no space for a watch'), { code: 'ENOSPC' }));
    broken.fail(new Error('again'));
    expect(ends).toEqual(['failed']);
    expect(broken.isClosed()).toBe(true);

    const gone = manualWatch();

    gone.fs.watch(join(folder, 'never-made'), { recursive: true }, listener);
    gone.change('rename', 'x');
    await gone.due.shift()!();
    expect(ends).toEqual(['failed', 'not-found']);
});

test('lists at most the cap and says so, while names holds every one', async () => {
    const root = join(folder, 'many');

    await mkdir(root);
    await Promise.all(Array.from({ length: 5 }, (_, i) => writeFile(join(root, `${i}`), '')));

    const listing = await hostFs.list(root, { limit: 3 });

    expect(listing.entries).toHaveLength(3);
    expect(listing.truncated).toBe(true);
    expect((await hostFs.list(root)).truncated).toBe(false);
    expect((await hostFs.names(root)).map(({ name, kind }) => `${kind} ${name}`).sort()).toEqual(['file 0', 'file 1', 'file 2', 'file 3', 'file 4']);
    expect(MAX_LIST_ENTRIES).toBeGreaterThan(5);
});

test.skipIf(process.platform === 'win32')('a copy keeps the permissions, and an exclusive one leaves a taken name alone', async () => {
    const root = join(folder, 'copy');

    await mkdir(root);
    await writeFile(join(root, 'run.sh'), 'run', { mode: 0o750 });
    await hostFs.copy(join(root, 'run.sh'), join(root, 'copied.sh'), { exclusive: true });
    expect((await stat(join(root, 'copied.sh'))).mode & 0o777).toBe(0o750);

    await writeFile(join(root, 'taken'), 'mine');
    expect(await codeOf(hostFs.copy(join(root, 'run.sh'), join(root, 'taken'), { exclusive: true }))).toBe('exists');
    expect(await readFile(join(root, 'taken'), 'utf8')).toBe('mine');
    await hostFs.copy(join(root, 'run.sh'), join(root, 'taken'), { exclusive: false });
    expect(await readFile(join(root, 'taken'), 'utf8')).toBe('run');
});

test.skipIf(process.platform === 'win32')('a write through a link changes the file it leads to and leaves the link', async () => {
    const link = join(folder, 'write-link');

    await writeFile(join(folder, 'write-target'), 'old');
    await symlink(join(folder, 'write-target'), link);
    await hostFs.write(link, new TextEncoder().encode('new'), { atomic: true });

    expect((await hostFs.lstat(link)).kind).toBe('symlink');
    expect(await readFile(join(folder, 'write-target'), 'utf8')).toBe('new');
});

test('a scratch folder is gone after its work, also when that failed', async () => {
    let scratch = '';

    await expect(
        withScratch(hostFs, async (made) => {
            scratch = made;
            await writeFile(join(made, 'index'), 'x');
            throw new Error('the work failed');
        })
    ).rejects.toThrow('the work failed');
    expect(await codeOf(hostFs.stat(scratch))).toBe('not-found');
});

test('the fake keeps files in memory and tells its watches where the change was made', async () => {
    const fs = new FakeProjectFs({ spawn: () => ({ code: 0, stdout: new TextEncoder().encode('ok'), stderr: '' }) }).seed({ '/work/app/a.ts': 'a' });
    const seen: string[][] = [];
    const ends: string[] = [];
    const unwatch = fs.watch(
        '/work/app',
        { recursive: false },
        {
            onChange: (burst) => seen.push(burst.kind === 'paths' ? burst.changes.map(({ path, kind }) => `${kind} ${path}`) : ['overflow']),
            onEnd: (error) => ends.push(error.code)
        }
    );

    await fs.write('/work/app/b.ts', new TextEncoder().encode('b'), { atomic: true });
    await fs.mkdir('/work/app/deep/er', { recursive: true });
    await fs.rename('/work/app/a.ts', '/work/app/c.ts', { noReplace: true });
    expect(await codeOf(fs.rename('/work/app/b.ts', '/work/app/c.ts', { noReplace: true }))).toBe('exists');
    fs.touch('/elsewhere/x');
    fs.endWatches();
    unwatch();
    await fs.delete('/work/app/b.ts');

    expect(seen).toEqual([['created /work/app/b.ts'], ['removed /work/app/a.ts', 'created /work/app/c.ts']]);
    expect(ends).toEqual(['ended']);
    expect(fs.text('/work/app/c.ts')).toBe('a');
    expect((await fs.list('/work/app', { depth: 2 })).entries.map((entry) => entry.name)).toEqual(['c.ts', 'deep', 'er']);
    expect(new TextDecoder().decode((await fs.spawn(['git', 'status'], { cwd: '/work/app', timeoutMs: null })).stdout)).toBe('ok');
    expect(fs.ran.map(({ argv }) => argv)).toEqual([['git', 'status']]);
    fs.refuse('/work/app/c.ts', 'outside-root');
    expect(await codeOf(fs.stat('/work/app/c.ts'))).toBe('outside-root');
});
