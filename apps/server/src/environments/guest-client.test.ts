import { expect, test } from 'bun:test';
import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { ProjectFsError } from '../disk/project-fs.ts';
import { GUEST_MAX_IN_FLIGHT, GUEST_OP_TIMEOUT_MS, GUEST_READY_TIMEOUT_MS, GuestFs, startGuestFs } from './guest-client.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

/* Timers a test runs by hand: `advance` runs what is due, in order. */
function manualClock() {
    let now = 0;
    const timers = new Set<{ at: number; run: () => unknown }>();

    return {
        schedule: (run: () => unknown, ms: number) => {
            const timer = { at: now + ms, run };

            timers.add(timer);

            return () => {
                timers.delete(timer);
            };
        },
        advance: (ms: number) => {
            now += ms;
            for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
                if (timer.at <= now) {
                    timers.delete(timer);
                    timer.run();
                }
            }
        }
    };
}

function guestWith(options: { stderr?: string } = {}) {
    let toMachine!: ReadableStreamDefaultController<Uint8Array>;
    const sent: Array<{ q: number; op: string; args: Record<string, unknown> }> = [];
    let spawnOptions!: ChatSpawnOptions;
    let ended = false;
    const clock = manualClock();
    const spawn = (given: ChatSpawnOptions): ChatProcess => {
        spawnOptions = given;

        return {
            pid: 1,
            stdin: {
                write: (chunk: string) => {
                    for (const line of chunk.split('\n').filter(Boolean)) {
                        sent.push(JSON.parse(line));
                    }
                },
                flush: () => undefined,
                end: () => {
                    ended = true;
                }
            },
            stdout: new ReadableStream({ start: (controller) => (toMachine = controller) }),
            stderr: options.stderr === undefined ? undefined : new Response(options.stderr).body!,
            kill: () => undefined
        };
    };
    const guest = new GuestFs({ key: 'env/box', command: ['exec', 'box'], cwd: '/', env: {}, spawn, schedule: clock.schedule });
    const say = (frame: unknown) => toMachine.enqueue(new TextEncoder().encode(`${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n`));
    const settle = () => new Promise((done) => setImmediate(done));

    const raw = (text: string) => toMachine.enqueue(new TextEncoder().encode(text));

    return { guest, say, raw, settle, sent, clock, exit: (code: number) => spawnOptions.onExit(code), stdinEnded: () => ended };
}

async function readyGuest() {
    const parts = guestWith();

    parts.say('Welcome to the box');
    parts.say({ ready: true, platform: 'linux' });
    await parts.guest.ready;

    return parts;
}

test('answers a call with its reply, skipping lines that are no frames, and chooses POSIX paths', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const stat = guest.stat('/work/app/a.ts');

    await settle();
    expect(sent).toEqual([{ q: 1, op: 'stat', args: { p: '/work/app/a.ts' } }]);
    say('motd line');
    say({ a: 1, ok: true, r: { kind: 'file', size: 3, mtimeMs: 5, mode: 0o644 } });

    expect(await stat).toEqual({ kind: 'file', size: 3, mtimeMs: 5, mode: 0o644 });
    expect(guest.path.sep).toBe('/');
});

test('carries bytes in base64 both ways', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const read = guest.read('/work/a.bin', { offset: 4 });

    await settle();
    expect(sent[0]!.args).toEqual({ p: '/work/a.bin', offset: 4, length: 1024 * 1024 });
    say({ a: 1, ok: true, r: Buffer.from([1, 2, 3]).toString('base64') });
    expect([...(await read)]).toEqual([1, 2, 3]);

    const write = guest.write('/work/b.txt', new TextEncoder().encode('hi'), { atomic: true });

    await settle();
    expect(sent[1]).toEqual({ q: 2, op: 'write', args: { p: '/work/b.txt', d: Buffer.from('hi').toString('base64'), atomic: true } });
    say({ a: 2, ok: true, r: null });
    await write;
});

test('writes a large file in pieces into a temporary file and one rename', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const bytes = new Uint8Array(2.5 * 1024 * 1024).fill(7);
    const write = guest.write('/work/big.bin', bytes, { atomic: true, mode: 0o600 });

    // Each piece waits for the one before it.
    for (let i = 0; i < 4; i++) {
        await settle();
        say({ a: sent.at(-1)!.q, ok: true, r: null });
    }
    await write;

    expect(sent.map((frame) => frame.op)).toEqual(['write', 'append', 'append', 'rename']);
    const temp = sent[0]!.args.p as string;

    expect(temp).toMatch(/^\/work\/\.big\.bin\.ruimte-.+\.tmp$/);
    expect(sent[0]!.args.mode).toBe(0o600);
    expect(sent[3]!.args).toEqual({ a: temp, b: '/work/big.bin' });
    const total = sent.slice(0, 3).reduce((sum, frame) => sum + Buffer.from(frame.args.d as string, 'base64').length, 0);

    expect(total).toBe(bytes.length);
});

test('relays the guest refusal with its code', async () => {
    const { guest, say, settle } = await readyGuest();
    const read = guest.read('/etc/passwd');

    await settle();
    say({ a: 1, ok: false, e: { code: 'outside-root', message: '/etc/passwd is outside the folders this environment shares' } });

    const error = await read.catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProjectFsError);
    expect((error as ProjectFsError).code).toBe('outside-root');
    expect((error as ProjectFsError).message).toContain('/etc/passwd');
});

test('a call the guest does not answer in time fails with timeout, and its late answer is dropped', async () => {
    const { guest, say, settle, clock } = await readyGuest();
    const list = guest.list('/work');

    await settle();
    clock.advance(GUEST_OP_TIMEOUT_MS);
    expect(((await list.catch((e: unknown) => e)) as ProjectFsError).code).toBe('timeout');
    say({ a: 1, ok: true, r: [] });
    await settle();
});

test('a spawn waits for its own timeout plus a margin', async () => {
    const { guest, say, settle, sent, clock } = await readyGuest();
    const run = guest.spawn(['git', '--version'], { cwd: '/work', timeoutMs: 60_000 });

    await settle();
    expect(sent[0]!.args).toMatchObject({ argv: ['git', '--version'], cwd: '/work', timeoutMs: 60_000 });
    clock.advance(GUEST_OP_TIMEOUT_MS);
    say({ a: 1, ok: true, r: { code: 0, stdout: Buffer.from('git version 2').toString('base64'), stderr: '' } });

    const result = await run;

    expect(result.code).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toBe('git version 2');
});

test('a run streams its output, waits on no clock and holds no place among the calls in flight', async () => {
    const { guest, say, settle, sent, clock } = await readyGuest();
    const chunks: string[] = [];
    const run = guest.run(['sh', '-lc', 'make report'], { cwd: '/work', onOutput: (chunk) => chunks.push(new TextDecoder().decode(chunk)) });

    await settle();
    expect(sent[0]).toEqual({ q: 1, op: 'run', args: { argv: ['sh', '-lc', 'make report'], cwd: '/work' } });
    say({ o: 1, d: Buffer.from('one ').toString('base64') });
    clock.advance(24 * 60 * 60 * 1000);
    say({ o: 1, d: Buffer.from('two').toString('base64') });

    // A full set of calls still goes out beside it.
    const calls = Array.from({ length: GUEST_MAX_IN_FLIGHT }, (_, i) => guest.stat(`/work/${i}`));

    await settle();
    expect(sent).toHaveLength(GUEST_MAX_IN_FLIGHT + 1);
    say({ a: 1, ok: true, r: { code: 4 } });
    expect(await run).toBe(4);
    expect(chunks).toEqual(['one ', 'two']);
    for (const [i] of calls.entries()) {
        say({ a: i + 2, ok: true, r: null });
    }
    await Promise.all(calls);
});

test('holds calls past the cap until an answer makes room', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const calls = Array.from({ length: GUEST_MAX_IN_FLIGHT + 2 }, (_, i) => guest.stat(`/work/${i}`));

    await settle();
    expect(sent).toHaveLength(GUEST_MAX_IN_FLIGHT);
    say({ a: 1, ok: true, r: null });
    await calls[0];
    expect(sent).toHaveLength(GUEST_MAX_IN_FLIGHT + 1);
});

test('a call made before the guest answers waits for it', async () => {
    const { guest, say, settle, sent } = guestWith();
    const stat = guest.stat('/work');

    await settle();
    expect(sent).toHaveLength(0);
    say({ ready: true, platform: 'linux' });
    await settle();
    expect(sent).toHaveLength(1);
    say({ a: 1, ok: true, r: { kind: 'directory', size: 0, mtimeMs: 0, mode: 0o755 } });
    expect((await stat).kind).toBe('directory');
});

test('tells a watch its coalesced paths, and stops it in the guest when it is disposed', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const seen: string[][] = [];
    const unwatch = guest.watch('/work', { recursive: true }, (paths) => seen.push(paths));

    await settle();
    expect(sent[0]).toEqual({ q: 1, op: 'watch', args: { id: 1, root: '/work', recursive: true } });
    say({ a: 1, ok: true, r: { polling: false } });
    say({ w: 1, paths: ['/work/a.ts', '/work/b.ts'] });
    await settle();
    expect(seen).toEqual([['/work/a.ts', '/work/b.ts']]);

    unwatch();
    await settle();
    expect(sent[1]).toEqual({ q: 2, op: 'unwatch', args: { id: 1 } });
    say({ w: 1, paths: ['/work/c.ts'] });
    await settle();
    expect(seen).toHaveLength(1);
});

test('once the guest ends, every pending and later call fails with its reason, and it is not started again', async () => {
    const { guest, settle, exit, stdinEnded } = await readyGuest();
    const pending = guest.stat('/work');

    await settle();
    exit(1);

    const error = (await pending.catch((e: unknown) => e)) as ProjectFsError;

    expect(error.code).toBe('ended');
    expect(error.message).toBe('the file guest ended with 1');
    expect(await guest.ended).toBe('the file guest ended with 1');
    expect(guest.endReason).toBe('the file guest ended with 1');
    expect(stdinEnded()).toBe(true);
    expect(((await guest.read('/work/a').catch((e: unknown) => e)) as ProjectFsError).code).toBe('ended');
});

test('a guest that ends before it answers rejects ready with what it said', async () => {
    const { guest, exit } = guestWith({ stderr: 'ruimte-fs: this environment has neither node nor bun\n' });

    exit(127);

    await expect(guest.ready).rejects.toThrow('the file guest ended with 127: ruimte-fs: this environment has neither node nor bun');
    await guest.ended;
});

test('a guest that never answers is given up on', async () => {
    const { guest, clock } = guestWith();

    clock.advance(GUEST_READY_TIMEOUT_MS);

    await expect(guest.ready).rejects.toThrow('the file guest did not start in time');
});

test('a line far too long ends the guest', async () => {
    const { guest, raw } = await readyGuest();

    // No newline, so it keeps growing past the cap.
    for (let i = 0; i < 5; i++) {
        raw('x'.repeat(1024 * 1024));
    }

    expect(await guest.ended).toBe('the file guest sent a line too long');
});

test('starts the guest through the exec prefix, quoted into one argument for a joining prefix', async () => {
    let command: string[] = [];
    const spawn = (given: ChatSpawnOptions): ChatProcess => {
        command = given.command;

        return {
            pid: 1,
            stdin: { write: () => undefined, flush: () => undefined, end: () => undefined },
            stdout: new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('{"ready":true,"platform":"linux"}\n')) }),
            kill: () => undefined
        };
    };
    const guest = await startGuestFs({ key: 'env/box', prefix: ['ssh', 'host'], joinsArguments: true, roots: ['/work/app'], spawn, env: {}, cwd: '/' });

    expect(command.slice(0, 2)).toEqual(['ssh', 'host']);
    expect(command).toHaveLength(3);
    expect(command[2]).toContain("'ruimte-fs'");
    expect(command[2]).toContain(`'["/work/app"]'`);
    guest.end();
});
