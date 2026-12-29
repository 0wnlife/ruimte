import { expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import type { FileSystemWatcher } from '@adecore/lsp';
import { ProjectFileWatcher, type FileChange } from './file-watch.ts';
import { insideWatches, type MatchBurst } from './inside-glob.ts';

const folder = resolve('/work');

test('a later deletion cannot reach the language server before a slow creation', async () => {
    const seams = new FakeWatch();
    const created = Promise.withResolvers<'file'>();
    const changes: FileChange[] = [];
    let reads = 0;
    const watcher = new ProjectFileWatcher({
        folder,
        seams,
        wants: () => true,
        stat: async () => (reads++ === 0 ? created.promise : null),
        onChanges: (batch) => changes.push(...batch)
    });

    seams.on(folder).emit('index.ts', 'rename');
    const first = seams.settle();
    seams.on(folder).emit('index.ts', 'rename');
    await seams.settle();
    created.resolve('file');
    await first;
    watcher.close();

    expect(changes.map((change) => change.type)).toEqual([1, 3]);
});

test('a watch that failed is opened again at once, and one that keeps failing waits for the next document', async () => {
    const seams = new FakeWatch();
    const failures: Array<(error: Error) => void> = [];
    const changes: FileChange[] = [];
    const watcher = new ProjectFileWatcher({
        folder,
        seams: {
            schedule: seams.schedule,
            watch: (path, options, listener) => {
                const opened = seams.watch(path, options, listener);

                return { on: (_event, fail) => failures.push(fail), close: () => opened.close() };
            }
        },
        platform: 'darwin',
        wants: () => true,
        stat: async () => 'file',
        onChanges: (batch) => changes.push(...batch)
    });

    failures[0]!(new Error('lost'));
    seams.on(folder).emit('index.ts');
    await seams.settle();

    expect(changes.map((change) => change.path)).toEqual([join(folder, 'index.ts')]);

    failures[1]!(new Error('lost again'));

    expect(seams.openOn(folder)).toHaveLength(0);

    watcher.addDirectory(join(folder, 'src'));

    expect(seams.openOn(folder)).toHaveLength(1);

    watcher.close();
});

test('a storm of new names never costs more than a burst may, and then counts as asked for until a second later', async () => {
    const seams = new FakeWatch();
    const watchers: FileSystemWatcher[] = Array.from({ length: 4 }, () => ({ globPattern: `${'*a'.repeat(499)}b` }));
    const asked: boolean[] = [];
    const told: string[] = [];
    let spent = 0;
    // Two servers of the same project.
    const servers = [watchers, watchers.slice(0, 1)];
    const watches = (path: string, burst: MatchBurst): boolean =>
        servers.some((patterns) => ([1, 2, 3] as const).some((type) => insideWatches(patterns, folder, path, type, burst)));
    const watcher = new ProjectFileWatcher({
        folder,
        seams,
        wants: (path, burst) => {
            const budget = burst.of(path);
            const take = budget.take.bind(budget);

            budget.take = () => {
                spent++;
                take();
            };
            asked.push(watches(path, burst));

            return asked.at(-1)!;
        },
        stat: async () => 'file',
        onChanges: (batch) => told.push(...batch.map(({ path }) => path))
    });
    const name = (i: number): string => `${'a'.repeat(200)}${String(i).padStart(4, 'a')}`;

    seams.on(folder).emit(name(500), 'rename');
    // One budget for the name, over every pattern, server and kind of change.
    expect(spent).toBeGreaterThan(900_000);
    expect(spent).toBeLessThan(1_001_000);

    for (let i = 0; i < 500; i++) {
        seams.on(folder).emit(name(i), 'rename');
    }

    expect(spent).toBeGreaterThan(4_000_000);
    expect(spent).toBeLessThan(5_010_000);
    expect(asked.at(-1)).toBe(true);
    await seams.settle();
    expect(told).toContain(join(folder, name(499)));

    const before = spent;

    seams.on(folder).emit(name(1), 'rename');
    expect(spent - before).toBeGreaterThan(900_000);
    watcher.close();
    expect(seams.pending).toBe(0);
});

test('closing a project during a checkout skips the remaining file reads', async () => {
    const seams = new FakeWatch();
    const read = Promise.withResolvers<'file'>();
    const changes: FileChange[] = [];
    let reads = 0;
    const watcher = new ProjectFileWatcher({
        folder,
        seams,
        wants: () => true,
        stat: () => {
            reads++;

            return read.promise;
        },
        onChanges: (batch) => changes.push(...batch)
    });
    const directory = seams.on(folder);

    for (let i = 0; i < 5000; i++) {
        directory.emit(`file-${i}.ts`);
    }

    const pending = seams.settle();
    const started = reads;
    watcher.close();
    read.resolve('file');
    await pending;

    expect(started).toBeGreaterThan(0);
    expect(started).toBeLessThanOrEqual(32);
    expect(reads).toBe(started);
    expect(changes).toEqual([]);
});
