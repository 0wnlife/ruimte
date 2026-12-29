import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnChatProcess } from '@adecore/agents/chat';
import { insideTrashOf } from '../disk/inside-trash.ts';
import { startGuestFs, type GuestFs } from '../environments/guest-client.ts';
import { insideWorktreeRoot } from '../environments/location.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { listInside, planCreateInside, planDeleteInside, planRenameInside, readInside, writeInside } from './inside-files.ts';
import { insidePlaces, type InsidePlace } from './inside-place.ts';
import { grepInside, searchInside } from './inside-search.ts';
import { InsideWatcher } from './inside-watch.ts';

// A project inside an environment, reached the way the machine reaches one: through a real file guest under `node`, with no exec prefix.
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-inside-')));
const folder = join(base, 'app');
const runtime = Bun.which('node') !== null ? 'node' : 'bun';
let guest: GuestFs;
let place: InsidePlace;

beforeAll(async () => {
    await mkdir(join(folder, 'src'), { recursive: true });
    await writeFile(join(folder, 'README.md'), '# App\nhello inside\n');
    await writeFile(join(folder, 'src', 'main.ts'), 'export const greeting = "hello";\n');
    await writeFile(join(base, 'secret'), 'outside the project');

    // No `rg` on the guest's PATH, so the search without it is what runs; git lists the files where it is there.
    const bin = join(base, 'bin');

    await mkdir(bin);
    await symlink(Bun.which(runtime)!, join(bin, runtime));
    for (const tool of ['sh', 'git', 'cat', 'sleep']) {
        const found = Bun.which(tool);

        if (found !== null) {
            await symlink(found, join(bin, tool));
        }
    }
    guest = await startGuestFs({
        place: placeInside({ environment: 'test', instance: 'inside' }),
        prefix: [],
        joinsArguments: false,
        roots: [folder, join(base, 'worktree', 'app')],
        spawn: spawnChatProcess,
        env: { PATH: bin },
        cwd: base
    });

    const places = insidePlaces({
        locationOf: () => ({ environment: 'test/box', instance: 'one' }),
        fsAt: () => guest,
        worktreeRootOf: (_place, path) => insideWorktreeRoot(path),
        folderOf: async () => folder,
        holdersOf: () => ['client']
    });

    place = (await places.placeOf('inside'))!;
});

afterAll(async () => {
    guest?.end();
    await rm(base, { recursive: true, force: true });
});

function until(check: () => boolean, ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms;

    return new Promise((done, fail) => {
        const tick = () => {
            if (check()) {
                done();
            } else if (Date.now() > deadline) {
                fail(new Error('timed out waiting'));
            } else {
                setTimeout(tick, 25);
            }
        };

        tick();
    });
}

describe.skipIf(process.platform === 'win32')('the files of a project inside, through a real guest', () => {
    test('lists and reads', async () => {
        const listed = await listInside(place, folder, { depth: 2 });

        expect(listed.entries.map((entry) => entry.path)).toEqual([join(folder, 'src'), join(folder, 'src', 'main.ts'), join(folder, 'README.md')]);
        expect(await readInside(place, join(folder, 'README.md'))).toMatchObject({ kind: 'text', text: '# App\nhello inside\n' });
        await expect(readInside(place, join(base, 'secret'))).rejects.toMatchObject({ code: 'outside-project' });
    });

    test('writes against the mtime it read', async () => {
        const read = await readInside(place, join(folder, 'README.md'));

        if (read.kind !== 'text') {
            throw new Error('expected text');
        }
        await writeInside(place, join(folder, 'README.md'), '# App\nhello again\n', read.mtime);
        expect(await readInside(place, join(folder, 'README.md'))).toMatchObject({ kind: 'text', text: '# App\nhello again\n' });
        await expect(writeInside(place, join(folder, 'README.md'), 'stale', read.mtime - 1)).rejects.toMatchObject({ code: 'stale' });
    });

    test('creates, renames and deletes into the trash inside', async () => {
        await (await planCreateInside(place, { path: join(folder, 'docs', 'new.md'), kind: 'file', text: 'made' })).run();
        await (await planRenameInside(place, join(folder, 'docs', 'new.md'), join(folder, 'docs', 'moved.md'))).run();
        expect(await readInside(place, join(folder, 'docs', 'moved.md'))).toMatchObject({ kind: 'text', text: 'made' });

        await (await planDeleteInside(place, join(folder, 'docs', 'moved.md'))).run();
        await expect(readInside(place, join(folder, 'docs', 'moved.md'))).rejects.toMatchObject({ code: 'not-found' });

        const { entries: trashed } = await guest.list(insideTrashOf(folder), { depth: 2 });

        expect(trashed.filter((entry) => entry.kind === 'file').map((entry) => entry.name)).toEqual(['moved.md']);
    });

    test('searches and greps without ripgrep', async () => {
        expect((await searchInside(place, folder, 'main')).files).toEqual(['src/main.ts']);

        const found = await grepInside(place, folder, 'greeting');

        expect(found.matches.map((match) => `${match.path}:${match.line}`)).toEqual(['src/main.ts:1']);
    });

    test('watches a change made inside', async () => {
        const watcher = new InsideWatcher();
        const changed: string[][] = [];

        watcher.subscribe('client', (event) => {
            if (event.event === 'fs.changed') {
                changed.push((event.payload as { changedPaths?: string[] }).changedPaths ?? []);
            }
        });
        watcher.watch('client', place, folder);
        // The guest's watch is up once it answers a request sent after it.
        await guest.stat(folder);
        await writeFile(join(folder, 'src', 'later.ts'), 'export {};\n');
        await until(() => changed.flat().includes(join(folder, 'src', 'later.ts')));
        watcher.detachAll('client');
    });
});
