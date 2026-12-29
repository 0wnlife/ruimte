import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnChatProcess } from '@adecore/agents/chat';
import { ProjectFsError } from '../disk/project-fs.ts';
import { startGuestFs, type GuestFs } from './guest-client.ts';
import { relayGuestArgs } from './relay.ts';

// The guest is the one program every environment runs, so a real `node` and `bun` run it here, with no exec prefix.
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-guest-')));
const outside = join(base, 'outside');

await mkdir(outside);
await writeFile(join(outside, 'secret'), 'secret');

afterAll(async () => {
    await rm(base, { recursive: true, force: true });
});

async function codeOf(work: Promise<unknown>): Promise<string> {
    const error = await work.then(
        () => null,
        (e: unknown) => e
    );

    return error instanceof ProjectFsError ? error.code : `not a ProjectFsError: ${String(error)}`;
}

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

const runtimes = (['node', 'bun'] as const).filter((runtime) => Bun.which(runtime) !== null);

for (const runtime of runtimes) {
    describe.skipIf(process.platform === 'win32')(`the file guest under ${runtime}`, () => {
        const root = join(base, runtime);
        let guest: GuestFs;

        test('starts and answers', async () => {
            await mkdir(root);
            // Only this runtime on the PATH the guest's `sh` looks in first, so `bun` gets its own turn.
            const bin = join(base, `${runtime}-bin`);

            await mkdir(bin);
            await symlink(Bun.which(runtime)!, join(bin, runtime));
            for (const tool of ['sh', 'git', 'cat', 'sleep']) {
                await symlink(Bun.which(tool)!, join(bin, tool));
            }
            guest = await startGuestFs({
                key: `test/${runtime}`,
                prefix: [],
                joinsArguments: false,
                roots: [root],
                spawn: spawnChatProcess,
                env: { PATH: bin },
                cwd: base
            });
            expect(guest.path.sep).toBe('/');
        });

        test('writes, reads, lists, renames and deletes', async () => {
            const bytes = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => i % 253);

            await guest.mkdir(join(root, 'src', 'deep'), { recursive: true });
            await guest.write(join(root, 'src', 'a.ts'), new TextEncoder().encode('hello'), { atomic: true, mode: 0o600 });
            await guest.write(join(root, 'big.bin'), bytes, { atomic: true });

            expect(await readFile(join(root, 'src', 'a.ts'), 'utf8')).toBe('hello');
            expect((await stat(join(root, 'src', 'a.ts'))).mode & 0o777).toBe(0o600);
            expect(Buffer.compare(await readFile(join(root, 'big.bin')), bytes)).toBe(0);
            expect(new TextDecoder().decode(await guest.read(join(root, 'src', 'a.ts'), { offset: 1, length: 3 }))).toBe('ell');
            expect((await guest.read(join(root, 'big.bin'))).length).toBe(1024 * 1024);
            expect((await guest.stat(join(root, 'src'))).kind).toBe('directory');
            expect((await guest.list(root, { depth: 2 })).map((entry) => entry.path).sort()).toEqual([
                join(root, 'big.bin'),
                join(root, 'src'),
                join(root, 'src', 'a.ts'),
                join(root, 'src', 'deep')
            ]);

            await guest.write(join(root, 'b.ts'), new TextEncoder().encode('b'), { atomic: false });
            expect(await codeOf(guest.rename(join(root, 'b.ts'), join(root, 'src', 'a.ts'), { noReplace: true }))).toBe('exists');
            await guest.rename(join(root, 'b.ts'), join(root, 'c.ts'), { noReplace: true });
            expect(await readFile(join(root, 'c.ts'), 'utf8')).toBe('b');
            expect(await codeOf(guest.delete(join(root, 'src')))).toBe('exists');
            await guest.delete(join(root, 'c.ts'));
            await guest.deleteTree(join(root, 'src'));
            expect(await codeOf(guest.stat(join(root, 'src')))).toBe('not-found');
        });

        test('refuses everything outside its roots, through links too', async () => {
            await symlink(outside, join(root, 'out-dir'));
            await symlink(join(outside, 'secret'), join(root, 'out-file'));
            await symlink(join(outside, 'nothing-yet'), join(root, 'dangling'));

            expect(await codeOf(guest.read(join(outside, 'secret')))).toBe('outside-root');
            expect(await codeOf(guest.read(join(root, '..', 'outside', 'secret')))).toBe('outside-root');
            expect(await codeOf(guest.read(join(root, 'out-file')))).toBe('outside-root');
            expect(await codeOf(guest.list(join(root, 'out-dir')))).toBe('outside-root');
            expect(await codeOf(guest.write(join(root, 'out-dir', 'planted'), new Uint8Array([1]), { atomic: true }))).toBe('outside-root');
            expect(await codeOf(guest.write(join(root, 'out-file'), new Uint8Array([1]), { atomic: false }))).toBe('outside-root');
            expect(await codeOf(guest.write(join(root, 'dangling'), new Uint8Array([1]), { atomic: false }))).toBe('outside-root');
            expect(await codeOf(guest.spawn(['git', '--version'], { cwd: outside }))).toBe('outside-root');
            expect(await codeOf(guest.read('relative/path'))).toBe('outside-root');
            expect(await readFile(join(outside, 'secret'), 'utf8')).toBe('secret');

            // A link itself is inside, so it may be seen and removed, never followed.
            expect((await guest.lstat(join(root, 'out-file'))).kind).toBe('symlink');
            await guest.delete(join(root, 'out-file'));
            expect(await readFile(join(outside, 'secret'), 'utf8')).toBe('secret');
        });

        test('reaches a folder the machine allows once it is allowed, and only then', async () => {
            expect(await codeOf(guest.read(join(outside, 'secret')))).toBe('outside-root');
            await guest.allow([outside]);
            expect(new TextDecoder().decode(await guest.read(join(outside, 'secret')))).toBe('secret');
        });

        test('runs a program inside a root', async () => {
            const result = await guest.spawn(['git', '--version'], { cwd: root });

            expect(result.code).toBe(0);
            expect(new TextDecoder().decode(result.stdout)).toStartWith('git version');

            const piped = await guest.spawn(['sh', '-c', 'cat; echo oops >&2; exit 3'], { cwd: root, stdin: 'from stdin' });

            expect(piped.code).toBe(3);
            expect(new TextDecoder().decode(piped.stdout)).toBe('from stdin');
            expect(piped.stderr).toBe('oops\n');
            expect(await codeOf(guest.spawn(['sh', '-c', 'sleep 5'], { cwd: root, timeoutMs: 200 }))).toBe('timeout');
        });

        test('streams a command it runs with no cap on what it prints', async () => {
            let printed = 0;
            const code = await guest.run(['sh', '-c', 'i=0; while [ $i -lt 3000 ]; do printf "%01000d" 0; i=$((i + 1)); done; echo oops >&2; exit 5'], {
                cwd: root,
                onOutput: (chunk) => {
                    printed += chunk.byteLength;
                }
            });

            expect(code).toBe(5);
            expect(printed).toBe(3_000_000 + 'oops\n'.length);
        });

        test('tells a watch what changed', async () => {
            const seen: string[] = [];
            const unwatch = guest.watch(root, { recursive: true }, (paths) => seen.push(...paths));

            // The watch starts with the guest's answer; a write before it would go unseen.
            await guest.stat(root);
            await guest.stat(root);
            await writeFile(join(root, 'watched.txt'), 'x');
            await until(() => seen.includes(join(root, 'watched.txt')));
            unwatch();
        });

        test('ends, and every call after it fails with the reason', async () => {
            guest.end();
            expect(await guest.ended).toBe('it was ended');
            expect(await codeOf(guest.stat(root))).toBe('ended');
        });
    });
}

test.skipIf(process.platform === 'win32' || runtimes.length === 0)('the same guest still listens in its relay role', async () => {
    const child = Bun.spawn(relayGuestArgs(0), { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    const reader = child.stdout.getReader();
    const { value } = await reader.read();

    expect(new TextDecoder().decode(value)).toBe('{"c":-1,"t":"r"}\n');
    await child.stdin.end();
    expect(await child.exited).toBe(0);
});
