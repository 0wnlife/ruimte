import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { spawnChatProcess } from '@adecore/agents/chat';
import { buildTar, buildZip } from '../disk/test-archives.ts';
import { startGuestFs, type GuestFs } from '../environments/guest-client.ts';
import { insideWorktreeRoot } from '../environments/location.ts';
import { insidePlaces, type InsidePlace } from '../fs/inside-place.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { listArchive, readArchiveEntry } from './archive.ts';
import { planExtractInside } from './extract-inside.ts';
import { fsArchive } from './source.ts';

// An archive of a project inside an environment, read and unpacked the way the machine reaches one: through a real file guest.
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-archive-inside-')));
const folder = join(base, 'app');
const runtime = Bun.which('node') !== null ? 'node' : 'bun';
// More than one read of the guest, so a zip's directory and an entry's data are found across pieces.
const big = new Uint8Array(3 * 1024 * 1024).map((_, index) => index % 251);
let guest: GuestFs;
let place: InsidePlace;

beforeAll(async () => {
    await mkdir(folder, { recursive: true });
    await writeFile(
        join(folder, 'site.zip'),
        buildZip([
            { name: 'docs/readme.md', data: '# Read me' },
            { name: 'bin/run', data: '#!/bin/sh\n', mode: 0o100755 },
            { name: 'big.bin', data: big, method: 0 }
        ])
    );
    await writeFile(join(folder, 'logs.tgz'), gzipSync(buildTar([{ name: 'a.log', data: 'first' }])));

    const bin = join(base, 'bin');

    await mkdir(bin);
    await symlink(Bun.which(runtime)!, join(bin, runtime));
    await symlink(Bun.which('sh')!, join(bin, 'sh'));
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

describe.skipIf(process.platform === 'win32')('an archive inside, through a real guest', () => {
    test('lists a zip and a compressed tar', async () => {
        expect((await listArchive(fsArchive(guest, join(folder, 'site.zip')))).entries.map((entry) => entry.path)).toEqual([
            'docs/readme.md',
            'bin/run',
            'big.bin'
        ]);
        expect(await listArchive(fsArchive(guest, join(folder, 'logs.tgz')))).toMatchObject({ format: 'tar-gzip', entries: [{ path: 'a.log' }] });
    });

    test('reads an entry whole, also one larger than a read of the guest', async () => {
        expect(new TextDecoder().decode((await readArchiveEntry(fsArchive(guest, join(folder, 'site.zip')), 'docs/readme.md')).bytes)).toBe('# Read me');
        expect((await readArchiveEntry(fsArchive(guest, join(folder, 'site.zip')), 'big.bin')).bytes).toEqual(big);
    });

    test('extracts into the project inside', async () => {
        const plan = await planExtractInside({ path: join(folder, 'site.zip'), to: join(folder, 'out') }, place);

        expect(await plan.run()).toMatchObject({ files: 3, skippedTotal: 0 });
        expect(await readFile(join(folder, 'out', 'docs', 'readme.md'), 'utf8')).toBe('# Read me');
        expect((await stat(join(folder, 'out', 'bin', 'run'))).mode & 0o111).not.toBe(0);
        expect(new Uint8Array(await readFile(join(folder, 'out', 'big.bin')))).toEqual(big);
        await expect(planExtractInside({ path: join(folder, 'site.zip'), to: join(folder, 'out') }, place)).rejects.toMatchObject({ code: 'exists' });
        await expect(planExtractInside({ path: join(folder, 'site.zip'), to: join(base, 'elsewhere') }, place)).rejects.toMatchObject({
            code: 'outside-project'
        });
    });
});
