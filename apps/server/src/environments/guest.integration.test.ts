import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnChatProcess, type SpawnChatProcess } from '@adecore/agents/chat';
import { ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import { mtimeOf } from '../disk/mtime.ts';
import { projectKey } from '../disk/place-key.ts';
import { withScratch, type FsBurst, type FsChange } from '../disk/project-fs.ts';
import { readFile as readMachineFile } from '../fs/read.ts';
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

function isRunning(pid: number): boolean {
    try {
        return process.kill(pid, 0);
    } catch {
        return false;
    }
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
        // A sign-in the environment shows within a folder it shares.
        const signIn = join(root, 'home', '.account');
        const bin = join(base, `${runtime}-bin`);
        let guest: GuestFs;
        const startGuest = (prefix: string[] = [], spawn: SpawnChatProcess = spawnChatProcess): Promise<GuestFs> =>
            startGuestFs({
                place: { kind: 'environment', id: projectKey(runtime), life: 1 },
                prefix,
                joinsArguments: false,
                roots: [root],
                closed: [signIn],
                spawn,
                env: { PATH: bin },
                cwd: base
            });

        test('starts and answers', async () => {
            await mkdir(root);
            // Only this runtime on the PATH the guest's `sh` looks in first, so `bun` gets its own turn.
            await mkdir(bin);
            await symlink(Bun.which(runtime)!, join(bin, runtime));
            for (const tool of ['sh', 'git', 'cat', 'sleep', 'head', 'mkfifo', 'yes', 'sha256sum']) {
                await symlink(Bun.which(tool)!, join(bin, tool));
            }
            guest = await startGuest();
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
            expect((await guest.list(root, { depth: 2 })).entries.map((entry) => entry.path).sort()).toEqual([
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

        test('says whether a server listens in there', async () => {
            const server = createServer((socket) => socket.end());
            await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
            const address = server.address();
            const port = typeof address === 'object' && address !== null ? address.port : 0;

            expect(await guest.connects('127.0.0.1', port, 1_000)).toBe(true);
            await new Promise((done) => server.close(done));
            expect(await guest.connects('127.0.0.1', port, 1_000)).toBe(false);
        });

        test.each([0.3, 0.7])('tells the time of a file as the machine does, also %s ms into a millisecond', async (fraction) => {
            const path = join(root, 'timed.ts');

            await writeFile(path, 'a');
            await utimes(path, 1_000, (1_000_000 + fraction) / 1_000);

            const { mtime } = await readMachineFile(path);

            expect(mtime).toBe(mtimeOf(await guest.stat(path)));
            expect(mtime).toBe(mtimeOf(await hostFs.stat(path)));
            await rm(path);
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
            // Past what one request holds, so through a staged file.
            expect(await codeOf(guest.write(join(root, 'out-file'), new Uint8Array(1.5 * 1024 * 1024), { atomic: true }))).toBe('outside-root');
            expect(await codeOf(guest.copy(join(root, 'big.bin'), join(root, 'out-file'), { exclusive: false }))).toBe('outside-root');
            expect(await codeOf(guest.copy(join(root, 'out-file'), join(root, 'stolen'), { exclusive: true }))).toBe('outside-root');
            expect(await codeOf(guest.rename(join(root, 'big.bin'), join(root, 'out-dir', 'big.bin')))).toBe('outside-root');
            expect(await codeOf(guest.write(join(root, 'dangling'), new Uint8Array([1]), { atomic: false }))).toBe('not-found');
            expect(await codeOf(guest.spawn(['git', '--version'], { cwd: outside, timeoutMs: null }))).toBe('outside-root');
            expect(await codeOf(guest.read('relative/path'))).toBe('outside-root');
            expect(await codeOf(guest.deleteTree(root))).toBe('outside-root');
            expect((await guest.lstat(root)).kind).toBe('directory');
            expect(await readFile(join(outside, 'secret'), 'utf8')).toBe('secret');

            // A link itself is inside, so it may be seen and removed, never followed.
            expect((await guest.lstat(join(root, 'out-file'))).kind).toBe('symlink');
            await guest.delete(join(root, 'out-file'));
            expect(await readFile(join(outside, 'secret'), 'utf8')).toBe('secret');
            expect(await readdir(outside)).toEqual(['secret']);
        });

        test('a large write through a link inside changes the file it leads to', async () => {
            const bytes = new Uint8Array(1.5 * 1024 * 1024).fill(9);

            await writeFile(join(root, 'linked'), 'old');
            await symlink(join(root, 'linked'), join(root, 'link'));
            await guest.write(join(root, 'link'), bytes, { atomic: true });

            expect((await guest.lstat(join(root, 'link'))).kind).toBe('symlink');
            expect(Buffer.compare(await readFile(join(root, 'linked')), bytes)).toBe(0);
        });

        test('hands out every name of a folder past the cap of a list, which says it was cut', async () => {
            const many = join(root, 'many');

            await mkdir(many);
            await Promise.all(Array.from({ length: 10_050 }, (_, i) => writeFile(join(many, `file-${i}`), '')));

            expect(await guest.names(many)).toHaveLength(10_050);

            const listing = await guest.list(many);

            expect(listing.entries).toHaveLength(10_000);
            expect(listing.truncated).toBe(true);
            await guest.deleteTree(many);
        });

        test('copies with the permissions, and only over a taken name when it may', async () => {
            await guest.write(join(root, 'run.sh'), new TextEncoder().encode('run'), { atomic: false, mode: 0o750 });
            await guest.copy(join(root, 'run.sh'), join(root, 'copied.sh'), { exclusive: true });
            expect((await stat(join(root, 'copied.sh'))).mode & 0o777).toBe(0o750);
            expect(await codeOf(guest.copy(join(root, 'big.bin'), join(root, 'copied.sh'), { exclusive: true }))).toBe('exists');
            expect(await readFile(join(root, 'copied.sh'), 'utf8')).toBe('run');
        });

        test('has a scratch folder outside its roots, for as long as the work takes', async () => {
            let made = '';

            await withScratch(guest, async (folder) => {
                made = folder;
                await guest.copy(join(root, 'run.sh'), join(folder, 'index'), { exclusive: true });
                expect(new TextDecoder().decode(await guest.read(join(folder, 'index')))).toBe('run');
            });
            expect(await codeOf(guest.stat(made))).toBe('not-found');
            expect(await stat(made).catch(() => null)).toBeNull();
        });

        test.skipIf(process.getuid?.() === 0)('says a folder nobody may read is one, and never that it is empty', async () => {
            const closed = join(root, 'shut', 'closed');

            await mkdir(closed, { recursive: true });
            await chmod(closed, 0o000);

            try {
                expect(await codeOf(guest.names(closed))).toBe('denied');
                expect(await codeOf(guest.list(closed))).toBe('denied');
                expect(await guest.list(join(root, 'shut'), { depth: 2 })).toMatchObject({ entries: [{ path: closed }], truncated: true });
            } finally {
                await chmod(closed, 0o700);
            }
        });

        test('reaches a folder the machine allows once it is allowed, and only then', async () => {
            expect(await codeOf(guest.read(join(outside, 'secret')))).toBe('outside-root');
            expect(await guest.allow([outside])).toEqual([outside]);
            expect(new TextDecoder().decode(await guest.read(join(outside, 'secret')))).toBe('secret');
        });

        test('never opens the sign-in, by its own path, by a link or when it is allowed', async () => {
            const link = join(root, 'to-account');

            await mkdir(signIn, { recursive: true });
            await writeFile(join(signIn, 'token'), 'token');
            await symlink(signIn, link);

            await guest.allow([signIn]);
            for (const folder of [signIn, link]) {
                expect(await codeOf(guest.read(join(folder, 'token')))).toBe('outside-root');
                expect(await codeOf(guest.write(join(folder, 'token'), new Uint8Array(), { atomic: true }))).toBe('outside-root');
            }
            await rm(link);
        });

        test('opens no link, neither one that is there nor one put in the place of an opened folder', async () => {
            const secret = join(base, `${runtime}-secret`);
            const worktree = join(base, `${runtime}-worktree`);

            await Promise.all([mkdir(secret), mkdir(worktree)]);
            await writeFile(join(secret, 'key'), 'key');
            await symlink(secret, join(base, `${runtime}-link`));

            expect(await guest.allow([join(base, `${runtime}-link`), join(base, `${runtime}-gone`), worktree])).toEqual([worktree]);
            expect(await codeOf(guest.read(join(base, `${runtime}-link`, 'key')))).toBe('outside-root');

            await rm(worktree, { recursive: true });
            await symlink(secret, worktree);
            expect(await codeOf(guest.read(join(worktree, 'key')))).toBe('outside-root');
        });

        test('runs a program inside a root', async () => {
            const result = await guest.spawn(['git', '--version'], { cwd: root, timeoutMs: null });

            expect(result.code).toBe(0);
            expect(new TextDecoder().decode(result.stdout)).toStartWith('git version');

            const piped = await guest.spawn(['sh', '-c', 'cat; echo oops >&2; exit 3'], { cwd: root, stdin: 'from stdin', timeoutMs: null });

            expect(piped.code).toBe(3);
            expect(new TextDecoder().decode(piped.stdout)).toBe('from stdin');
            expect(piped.stderr).toBe('oops\n');
            expect(await codeOf(guest.spawn(['sh', '-c', 'sleep 5'], { cwd: root, timeoutMs: 200 }))).toBe('timeout');
            expect(await codeOf(guest.spawn(['ruimte-no-such-program'], { cwd: root, timeoutMs: null }))).toBe('not-started');
            expect(await codeOf(guest.spawn(['git', '--version'], { cwd: join(root, 'gone'), timeoutMs: null }))).toBe('not-started');
        });

        test('carries more than one line holds, in and out', async () => {
            const bytes = new Uint8Array(6 * 1024 * 1024).map((_, i) => i % 249);
            const echoed = await guest.spawn(['cat'], { cwd: root, stdin: bytes, timeoutMs: null, maxBytes: null });
            const summed = await guest.spawn(['sha256sum'], { cwd: root, stdin: bytes, timeoutMs: null });

            expect(Buffer.compare(echoed.stdout, bytes)).toBe(0);
            expect(new TextDecoder().decode(summed.stdout)).toStartWith(createHash('sha256').update(bytes).digest('hex'));
            // One that stops reading early holds nothing up.
            expect((await guest.spawn(['head', '-c', '1'], { cwd: root, stdin: bytes, timeoutMs: null })).stdout).toHaveLength(1);
        });

        test('ends a program at its output limit, or drops the rest', async () => {
            let received = 0;

            expect(await codeOf(guest.spawn(['yes'], { cwd: root, timeoutMs: null, maxBytes: 100_000 }))).toBe('too-large');

            const result = await guest.run(['head', '-c', '3000000', '/dev/zero'], {
                cwd: root,
                timeoutMs: null,
                stdout: { maxBytes: 1000, past: 'discard' },
                stderr: { maxBytes: 1000, past: 'discard' },
                onOutput: (chunk) => (received += chunk.length)
            });

            expect(result).toEqual({ code: 0, truncated: true });
            expect(received).toBe(1000);
        });

        test('a cancel ends what the program started, by force when it does not listen', async () => {
            const controller = new AbortController();
            let started = '';
            const result = await guest.run(['sh', '-c', 'trap "" TERM; sleep 60 & echo $!; wait; wait'], {
                cwd: root,
                timeoutMs: null,
                signal: controller.signal,
                killAfterMs: 100,
                stdout: { maxBytes: null, past: 'stop' },
                stderr: { maxBytes: null, past: 'stop' },
                onOutput: (chunk) => {
                    started += new TextDecoder().decode(chunk);
                    controller.abort();
                }
            });

            expect(result.code).toBe(137);
            await until(() => !isRunning(Number(started)));
        });

        test('a pipe among the files is refused instead of waited on', async () => {
            await guest.spawn(['mkfifo', join(root, 'pipe')], { cwd: root, timeoutMs: null });

            expect((await guest.lstat(join(root, 'pipe'))).kind).toBe('other');
            expect(await codeOf(guest.read(join(root, 'pipe')))).toBe('failed');
            expect((await guest.stat(root)).kind).toBe('directory');
        });

        test('tells a watch what changed, and that its folder is gone', async () => {
            const watched = join(root, 'watched');
            const seen: FsChange[] = [];
            const ends: string[] = [];
            let overflows = 0;

            await guest.mkdir(watched, { recursive: true });
            guest.watch(
                watched,
                { recursive: true },
                {
                    onChange: (burst) => {
                        if (burst.kind === 'overflow') {
                            overflows += 1;
                        } else {
                            seen.push(...burst.changes);
                        }
                    },
                    onEnd: (error) => ends.push(error.code)
                }
            );

            // The watch starts with the guest's answer; a write before it would go unseen. On a Mac it runs once it said that anything may have changed.
            await guest.stat(root);
            await until(() => process.platform !== 'darwin' || overflows > 0);
            await writeFile(join(watched, 'a.txt'), 'x');
            await until(() => seen.some(({ path }) => path === join(watched, 'a.txt')));
            await rm(join(watched, 'a.txt'));
            await until(() => seen.some(({ path, kind }) => path === join(watched, 'a.txt') && kind === 'removed'));
            await rm(watched, { recursive: true });
            await until(() => ends.length > 0);
            expect(ends).toEqual(['not-found']);
        });

        test('a program it cannot start for lack of file descriptors fails alone', async () => {
            const few = await startGuest(['sh', '-c', 'ulimit -n 40; exec "$@"', 'sh']);

            try {
                const controller = new AbortController();
                const runs = Array.from({ length: 30 }, () =>
                    few.spawn(['sleep', '60'], { cwd: root, timeoutMs: null, signal: controller.signal }).then(
                        () => 'ran',
                        (e: unknown) => (e as ProjectFsError).code
                    )
                );
                // A refusal comes at once; the ones that started end with the cancel.
                expect(await Promise.race(runs)).toBe('not-started');
                controller.abort();
                expect([...new Set(await Promise.all(runs))].sort()).toEqual(['not-started', 'ran']);
                expect((await few.stat(root)).kind).toBe('directory');
            } finally {
                few.end();
            }
        });

        test.each(['SIGTERM', 'SIGHUP'] as const)('takes along what it started when %s ends it', async (signal) => {
            let pid = 0;
            const signaled = await startGuest([], (given) => {
                const child = spawnChatProcess(given);

                pid = child.pid;

                return child;
            });
            const scratch = await signaled.scratch();
            let started = '';
            const running = codeOf(
                signaled.run(['sh', '-c', 'trap "" TERM; sleep 60 & echo $!; wait; wait'], {
                    cwd: root,
                    timeoutMs: null,
                    stdout: { maxBytes: null, past: 'stop' },
                    stderr: { maxBytes: null, past: 'stop' },
                    onOutput: (chunk) => {
                        started += new TextDecoder().decode(chunk);
                    }
                })
            );

            await until(() => started.endsWith('\n'));
            process.kill(pid, signal);
            // A second one while it cleans up changes nothing.
            process.kill(pid, signal);
            await signaled.ended;
            await running;
            await until(() => !isRunning(Number(started)));
            expect(await codeOf(hostFs.stat(scratch))).toBe('not-found');
        });

        test('ends, and every call after it fails with the reason', async () => {
            guest.end();
            expect(await guest.ended).toBe('it was ended');
            expect(await codeOf(guest.stat(root))).toBe('ended');
        });
    });
}

/*
 * `fs.watch` as a Mac has it, for a runtime to load first: one stream for all watchers, which starts over whenever one
 * joins or leaves, tells nothing of what happens until it runs, and never that a watched folder itself went.
 */
const MAC_WATCH = `
const fs = require('node:fs');
const path = require('node:path');
const watch = fs.watch;
let runsAt = 0;
const restart = () => { runsAt = Date.now() + 150; };
Object.defineProperty(process, 'platform', { value: 'darwin' });
fs.watch = (root, options, listener) => {
    const real = watch(root, options, (event, name) => { if (Date.now() >= runsAt && name && fs.existsSync(root)) listener(event, name); });
    const close = real.close.bind(real);
    restart();
    real.close = () => { restart(); close(); };
    return real;
};
require('node:module').syncBuiltinESMExports();
`;

for (const runtime of runtimes) {
    test.skipIf(process.platform === 'win32')(
        `the guest under ${runtime} misses nothing on a Mac, where a watch starts late and is silent about its own folder`,
        async () => {
            const root = join(base, `${runtime}-mac`);
            const preload = join(base, `${runtime}-mac.cjs`);
            const first = join(root, 'first');
            const second = join(root, 'second');
            const heard: string[] = [];
            const ends: string[] = [];

            await mkdir(first, { recursive: true });
            await mkdir(second);
            await writeFile(preload, MAC_WATCH);

            const guest = await startGuestFs({
                place: { kind: 'environment', id: projectKey(runtime), life: 1 },
                prefix: [],
                joinsArguments: false,
                roots: [root],
                spawn: spawnChatProcess,
                env: { PATH: join(base, `${runtime}-bin`), NODE_OPTIONS: `--require ${preload}`, BUN_OPTIONS: `--preload ${preload}` },
                cwd: base
            });
            const listen = (name: string) => ({
                onChange: (burst: FsBurst) => heard.push(...(burst.kind === 'overflow' ? [`${name} anything`] : burst.changes.map((change) => change.path))),
                onEnd: (error: ProjectFsError) => ends.push(`${name} ${error.code}`)
            });

            try {
                guest.watch(first, { recursive: true }, listen('first'));
                await guest.stat(root);
                await writeFile(join(first, 'a.txt'), 'x');
                await until(() => heard.includes('first anything'));
                heard.length = 0;

                // The stream starts over for the second, so the first cannot tell what it missed meanwhile.
                guest.watch(second, { recursive: true }, listen('second'));
                await guest.stat(root);
                await writeFile(join(first, 'b.txt'), 'x');
                await until(() => heard.includes('first anything') && heard.includes('second anything'));
                await writeFile(join(second, 'c.txt'), 'x');
                await until(() => heard.includes(join(second, 'c.txt')));

                await rm(second, { recursive: true });
                await until(() => ends.length > 0);
                expect(ends).toEqual(['second not-found']);
            } finally {
                guest.end();
            }
        }
    );
}

test.skipIf(process.platform === 'win32' || runtimes.length === 0)('the same guest still listens in its relay role', async () => {
    const child = Bun.spawn(relayGuestArgs(0), { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    const reader = child.stdout.getReader();
    const { value } = await reader.read();

    expect(new TextDecoder().decode(value)).toBe('{"c":-1,"t":"r"}\n');
    await child.stdin.end();
    expect(await child.exited).toBe(0);
});

test.skipIf(process.platform === 'win32' || runtimes.length === 0)(
    'the relay role reads no more of a connection than its window until the machine took it',
    async () => {
        const window = 256 * 1024;
        const holder = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } });
        const port = holder.port;
        holder.stop(true);
        const child = Bun.spawn(relayGuestArgs(port), { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
        const reader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let buffered = '';
        const next = async (): Promise<{ c: number; t: string; d?: string; n?: number }> => {
            while (!buffered.includes('\n')) {
                buffered += decoder.decode((await reader.read()).value, { stream: true });
            }
            const end = buffered.indexOf('\n');
            const line = buffered.slice(0, end);
            buffered = buffered.slice(end + 1);

            return JSON.parse(line);
        };
        const send = (frame: object): void => {
            child.stdin.write(`${JSON.stringify(frame)}\n`);
            void child.stdin.flush();
        };

        expect((await next()).t).toBe('r');
        const client = connect(port, '127.0.0.1');
        const received: Buffer[] = [];
        client.on('data', (data: Buffer) => received.push(data));
        client.write(Buffer.alloc(4 * window));
        expect((await next()).t).toBe('o');
        let read = 0;
        while (read < window) {
            read += Buffer.from((await next()).d!, 'base64').length;
        }
        // One read may go past it, and then nothing comes but the answer to what is sent now.
        expect(read).toBeLessThan(2 * window);
        send({ c: 0, t: 'd', d: Buffer.from('hello').toString('base64') });
        expect(await next()).toEqual({ c: 0, t: 'a', n: 5 });
        await until(() => received.length > 0);
        expect(Buffer.concat(received).toString()).toBe('hello');

        send({ c: 0, t: 'a', n: read });
        while (read < 4 * window) {
            const { length } = Buffer.from((await next()).d!, 'base64');
            read += length;
            send({ c: 0, t: 'a', n: length });
        }
        expect(read).toBe(4 * window);
        client.destroy();
        await child.stdin.end();
        expect(await child.exited).toBe(0);
    }
);
