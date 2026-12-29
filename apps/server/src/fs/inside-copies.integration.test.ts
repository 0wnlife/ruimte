import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnChatProcess } from '@adecore/agents/chat';
import { startGuestFs, type GuestFs } from '../environments/guest-client.ts';
import { insideWorktreeRoot } from '../environments/location.ts';
import { cloneRepository } from '../git/clone.ts';
import { gitExecutorOn, onGit } from '../git/executor.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { InsideCopies } from './inside-copies.ts';
import { insidePlaces, type InsidePlace } from './inside-place.ts';
import { revealInside } from './reveal.ts';

// What the machine needs a file of its own for, and a clone, for a project inside an environment, through a real file guest.
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-copies-inside-')));
const folder = join(base, 'app');
const temp = join(base, 'machine-temp');
const runtime = Bun.which('node') !== null ? 'node' : 'bun';
// More than one read of the guest.
const big = new Uint8Array(3 * 1024 * 1024).map((_, index) => index % 251);
let guest: GuestFs;
let place: InsidePlace;

beforeAll(async () => {
    await mkdir(join(folder, 'docs'), { recursive: true });
    await mkdir(temp);
    await writeFile(join(folder, 'big.bin'), big);
    await writeFile(join(folder, 'docs', 'readme.md'), '# Read me');
    await symlink('/etc/hosts', join(folder, 'docs', 'hosts'));

    const bin = join(base, 'bin');

    await mkdir(bin);
    for (const tool of [runtime, 'sh', 'git']) {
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
    place = (await insidePlaces({
        locationOf: () => ({ environment: 'test/box', instance: 'one' }),
        fsAt: () => guest,
        worktreeRootOf: (_place, path) => insideWorktreeRoot(path),
        folderOf: async () => folder,
        holdersOf: () => ['client']
    }).placeOf('inside'))!;
});

afterAll(async () => {
    guest?.end();
    await rm(base, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('a project inside, through a real guest', () => {
    test('copies a file larger than one read out to the machine, and a folder without its links', async () => {
        const copies = new InsideCopies({ temp });
        const file = await revealInside(place, join(folder, 'big.bin'), true, copies);
        expect(new Uint8Array(await readFile(file.copy!))).toEqual(big);

        const docs = await revealInside(place, join(folder, 'docs'), true, copies);
        expect(await readdir(docs.copy!)).toEqual(['readme.md']);
        expect(await readFile(join(docs.copy!, 'readme.md'), 'utf8')).toBe('# Read me');
        await expect(revealInside(place, join(base, 'machine-temp'), true, copies)).rejects.toMatchObject({ code: 'outside-project' });
    });

    test.skipIf(Bun.which('git') === null)('clones with git there, and leaves nothing behind when the remote cannot be reached', async () => {
        await expect(
            onGit(gitExecutorOn(guest), () =>
                cloneRepository({
                    url: 'https://127.0.0.1:9/nothing.git',
                    path: join(folder, 'vendor'),
                    job: { hold: () => undefined, canceled: false },
                    onProgress: () => undefined
                })
            )
        ).rejects.toMatchObject({ code: 'git-failed' });
        expect(await readdir(folder)).not.toContain('vendor');
    });
});
