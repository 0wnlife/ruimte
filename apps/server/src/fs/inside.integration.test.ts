import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnChatProcess } from '@adecore/agents/chat';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { insideTrashOf } from '../disk/inside-trash.ts';
import { MachineHome } from '../disk/machine-home.ts';
import { projectKey } from '../disk/place-key.ts';
import { startGuestFs, type GuestFs } from '../environments/guest-client.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { InsideCopies } from './inside-copies.ts';
import { listInside, planCreateInside, planDeleteInside, planRenameInside, readInside, writeInside } from './inside-files.ts';
import type { InsidePlace } from './inside-place.ts';
import { grepInside, searchInside } from './inside-search.ts';
import { InsideWatcher } from './inside-watch.ts';
import { revealInside } from './reveal.ts';

/*
 * A worktree that exists only inside, reached the way the machine reaches one: through a real file guest under `node`, with
 * no exec prefix. The project's own folder is `app` in there and `machine-app` here.
 */
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-inside-')));
const trees = join(base, 'app.worktrees');
const inside = join(trees, 'fix');
const project = join(base, 'app');
const machineProject = join(base, 'machine-app');
const temp = join(base, 'machine-temp');
const runtime = Bun.which('node') !== null ? 'node' : 'bun';
// More than one read of the guest.
const big = new Uint8Array(3 * 1024 * 1024).map((_, index) => index % 251);
const key = projectKey('app');
let guest: GuestFs;
let place: InsidePlace;

/* A path inside as it goes by here. */
function shown(...names: string[]): string {
    return insideOnlyFrom(key, [...base.split('/').filter(Boolean), ...names]);
}

const folder = shown('app.worktrees', 'fix');

beforeAll(async () => {
    await mkdir(join(inside, 'src'), { recursive: true });
    await mkdir(join(inside, 'docs'));
    await mkdir(project);
    await mkdir(temp);
    await writeFile(join(inside, 'README.md'), '# App\nhello inside\n');
    await writeFile(join(inside, 'src', 'main.ts'), 'export const greeting = "hello";\n');
    await writeFile(join(inside, 'docs', 'readme.md'), '# Read me');
    await writeFile(join(inside, 'big.bin'), big);
    await writeFile(join(project, 'notes.md'), 'of the project itself');
    await writeFile(join(base, 'secret'), 'outside the project');
    await symlink('/etc/hosts', join(inside, 'docs', 'hosts'));
    await symlink(project, join(inside, 'docs', 'project'));

    // No `rg` on the guest's PATH, so the search without it is what runs; git lists the files where it is there.
    const bin = join(base, 'bin');

    await mkdir(bin);
    for (const tool of [runtime, 'sh', 'git', 'cat', 'sleep']) {
        const found = Bun.which(tool);

        if (found !== null) {
            await symlink(found, join(bin, tool));
        }
    }
    guest = await startGuestFs({
        place: { kind: 'environment', id: key, life: 1 },
        prefix: [],
        joinsArguments: false,
        roots: [project, trees],
        spawn: spawnChatProcess,
        env: { PATH: bin },
        cwd: base
    });
    place = {
        projectId: 'app',
        fs: new MountedFs(guest, { life: 1, paths: new PathMap(key, [{ host: machineProject, inside: project }]), title: 'Box' }),
        roots: [shown('app.worktrees')],
        shownWorktrees: async () => [],
        folder: machineProject,
        within: null,
        home: new MachineHome(join(base, 'home'))
    };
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

describe.skipIf(process.platform === 'win32')('a worktree that exists only inside, through a real guest', () => {
    test('lists and reads', async () => {
        const listed = await listInside(place, join(folder, 'src'));

        expect(listed.entries.map((entry) => entry.path)).toEqual([join(folder, 'src', 'main.ts')]);
        expect(await readInside(place, join(folder, 'README.md'))).toMatchObject({ kind: 'text', text: '# App\nhello inside\n' });
        await expect(readInside(place, shown('secret'))).rejects.toMatchObject({ code: 'outside-project' });
        await expect(readInside(place, join(folder, '..', '..', 'secret'))).rejects.toMatchObject({ code: 'outside-project' });
    });

    test('follows a link into the project for a read and never for a change, and none that leads elsewhere', async () => {
        const linked = join(folder, 'docs', 'project');

        expect(await readInside(place, join(linked, 'notes.md'))).toMatchObject({ kind: 'text', text: 'of the project itself' });
        await expect(planCreateInside(place, { path: join(linked, 'new.md'), kind: 'file' })).rejects.toMatchObject({ code: 'outside-project' });
        await expect(planDeleteInside(place, join(linked, 'notes.md'))).rejects.toMatchObject({ code: 'outside-project' });
        await expect(readInside(place, join(folder, 'docs', 'hosts'))).rejects.toMatchObject({ code: 'outside-project' });
    });

    test('writes against the mtime it read', async () => {
        const read = await readInside(place, join(folder, 'README.md'));

        if (read.kind !== 'text') {
            throw new Error('expected text');
        }
        await writeInside(place, join(folder, 'README.md'), '# App\nhello again\n', read.mtime);
        expect(await readFile(join(inside, 'README.md'), 'utf8')).toBe('# App\nhello again\n');
        await expect(writeInside(place, join(folder, 'README.md'), 'stale', read.mtime - 1)).rejects.toMatchObject({ code: 'stale' });
    });

    test('creates, renames and deletes into the trash inside', async () => {
        await (await planCreateInside(place, { path: join(folder, 'new', 'made.md'), kind: 'file', text: 'made' })).run();
        await (await planRenameInside(place, join(folder, 'new', 'made.md'), join(folder, 'new', 'moved.md'))).run();
        expect(await readFile(join(inside, 'new', 'moved.md'), 'utf8')).toBe('made');

        await (await planDeleteInside(place, join(folder, 'new', 'moved.md'))).run();
        await expect(readInside(place, join(folder, 'new', 'moved.md'))).rejects.toMatchObject({ code: 'not-found' });

        const { entries: trashed } = await guest.list(insideTrashOf(guest, trees), { depth: 2 });

        expect(trashed.filter((entry) => entry.kind === 'file').map((entry) => entry.name)).toEqual(['.gitignore', 'moved.md']);
    });

    test('a check that passed changes nothing until it runs, and looks again then', async () => {
        const plan = await planCreateInside(place, { path: join(folder, 'later.md'), kind: 'file', text: 'planned' });

        expect(await readdir(inside)).not.toContain('later.md');
        await writeFile(join(inside, 'later.md'), 'made meanwhile');
        await expect(plan.run()).rejects.toMatchObject({ code: 'exists' });
        expect(await readFile(join(inside, 'later.md'), 'utf8')).toBe('made meanwhile');
    });

    test('searches and greps without ripgrep', async () => {
        expect((await searchInside(place, folder, 'main')).files).toEqual(['src/main.ts']);

        const found = await grepInside(place, folder, 'greeting');

        expect(found.matches.map((match) => `${match.path}:${match.line}`)).toEqual(['src/main.ts:1']);
    });

    test('watches a change made inside', async () => {
        const watcher = new InsideWatcher({ places: { heldPlaceOf: async () => place }, work: { onMove: () => () => undefined } });
        const changed: string[][] = [];

        watcher.subscribe('client', (event) => {
            if (event.event === 'fs.changed') {
                changed.push((event.payload as { changedPaths?: string[] }).changedPaths ?? []);
            }
        });
        await watcher.watch('client', folder);
        // The guest's watch is up once it answers a request sent after it.
        await guest.stat(inside);
        await writeFile(join(inside, 'src', 'later.ts'), 'export {};\n');
        await until(() => changed.flat().includes(join(folder, 'src', 'later.ts')));
        watcher.detachAll('client');
    });

    test('copies a file larger than one read out to the machine, and a folder without its links', async () => {
        const copies = new InsideCopies({ home: '/ruimte-home', temp });
        const file = await revealInside(place, join(folder, 'big.bin'), { copyOnly: true }, copies);
        expect(new Uint8Array(await readFile(file.copy!))).toEqual(big);

        const docs = await revealInside(place, join(folder, 'docs'), { copyOnly: true }, copies);
        expect(await readdir(docs.copy!)).toEqual(['readme.md']);
        await expect(revealInside(place, shown('machine-temp'), { copyOnly: true }, copies)).rejects.toMatchObject({ code: 'outside-project' });
    });
});
