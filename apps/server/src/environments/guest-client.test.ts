import { expect, test } from 'bun:test';
import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { ProjectFsError } from '../disk/fs-error.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsBurst } from '../disk/project-fs.ts';
import { GuestFs, startGuestFs } from './guest-client.ts';
import { GUEST_KILL_MS, GUEST_LEAVE_MS, GUEST_MAX_IN_FLIGHT, GUEST_OP_TIMEOUT_MS, GUEST_READY_TIMEOUT_MS } from './guest-link.ts';
import { GUEST_CHUNK, GUEST_MAX_UNBOUNDED_RUNS } from './guest-runs.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

const BOX = { kind: 'environment', id: projectKey('box'), life: 1 } as const;
const FILE = { kind: 'file', size: 3, mtimeMs: 5, mode: 0o644, identity: '1:2:3' };

async function codeOf(work: Promise<unknown>): Promise<unknown> {
    return await work.then(
        () => null,
        (error: unknown) => (error instanceof ProjectFsError ? error.code : error)
    );
}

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
    const signals: unknown[] = [];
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
            kill: (signal) => {
                signals.push(signal);
            }
        };
    };
    const guest = new GuestFs({ place: BOX, command: ['exec', 'box'], cwd: '/', env: {}, spawn, schedule: clock.schedule });
    const say = (frame: unknown) => toMachine.enqueue(new TextEncoder().encode(`${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n`));
    const settle = () => new Promise((done) => setImmediate(done));

    const raw = (text: string) => toMachine.enqueue(new TextEncoder().encode(text));

    return { guest, say, raw, settle, sent, clock, exit: (code: number) => spawnOptions.onExit(code), stdinEnded: () => ended, signals };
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
    say({ a: 1, ok: true, r: FILE });

    expect(await stat).toEqual({ ...FILE, kind: 'file' });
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

test('writes a large file in pieces, which the guest puts in place at the end', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const bytes = new Uint8Array(2.5 * GUEST_CHUNK).fill(7);
    const write = guest.write('/work/big.bin', bytes, { atomic: false, mode: 0o600 });

    // Each piece waits for the one before it.
    for (let i = 0; i < 5; i++) {
        await settle();
        say({ a: sent.at(-1)!.q, ok: true, r: i === 0 ? '/work/.big.tmp' : null });
    }
    await write;

    expect(sent.map((frame) => frame.op)).toEqual(['stage', 'append', 'append', 'append', 'commit']);
    expect(sent[0]!.args).toEqual({ p: '/work/big.bin' });
    expect(sent[4]!.args).toEqual({ t: '/work/.big.tmp', mode: 0o600 });
    const total = sent.slice(1, 4).reduce((sum, frame) => sum + Buffer.from(frame.args.d as string, 'base64').length, 0);

    expect(total).toBe(bytes.length);
});

test('a large write that fails takes its temporary file back and reports its own failure', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const code = codeOf(guest.write('/work/big.bin', new Uint8Array(2 * GUEST_CHUNK), { atomic: true }));

    await settle();
    say({ a: 1, ok: true, r: '/work/.big.tmp' });
    await settle();
    say({ a: 2, ok: false, e: { code: 'failed', message: 'the disk is full' } });
    await settle();
    expect(sent.at(-1)).toMatchObject({ op: 'abandon', args: { t: '/work/.big.tmp' } });
    say({ a: 3, ok: true, r: null });
    expect(await code).toBe('failed');
});

test('an answer that is not what was asked fails the call instead of reaching its caller', async () => {
    const { guest, say, settle } = await readyGuest();
    const listed = (path: string, name: string) => ({ entries: [{ ...FILE, path, name }], truncated: false });
    const cases: Array<[Promise<unknown>, unknown]> = [
        [guest.stat('/work'), null],
        [guest.stat('/work'), { ...FILE, size: '3' }],
        [guest.realpath('/work'), 'work'],
        [guest.read('/work/a', { length: 2 }), Buffer.from('abc').toString('base64')],
        [guest.read('/work/a'), 'not base64!'],
        [guest.list('/work'), []],
        [guest.list('/work'), listed('/work/../etc/passwd', '../etc/passwd')],
        [guest.list('/work'), listed('/etc/passwd', 'passwd')],
        [guest.list('/work'), listed('/work/a', 'b')],
        [guest.names('/work'), { names: [{ name: 'a/b', kind: 'file' }], more: false }],
        [guest.names('/work'), { names: [], more: true }]
    ];

    await settle();
    const codes = Promise.all(cases.map(([call]) => codeOf(call)));

    cases.forEach(([, answer], i) => say({ a: i + 1, ok: true, r: answer }));

    expect(await codes).toEqual(cases.map(() => 'failed'));
});

test('reads every page of a folder, and stops at a guest that repeats itself', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const names = guest.names('/work');

    await settle();
    say({
        a: 1,
        ok: true,
        r: {
            names: [
                { name: 'a', kind: 'file' },
                { name: 'b', kind: 'directory' }
            ],
            more: true
        }
    });
    await settle();
    expect(sent[1]!.args).toEqual({ p: '/work', after: 'b' });
    say({ a: 2, ok: true, r: { names: [{ name: 'c', kind: 'symlink' }], more: false } });
    expect((await names).map(({ name }) => name)).toEqual(['a', 'b', 'c']);

    const looped = codeOf(guest.names('/work'));

    await settle();
    say({ a: 3, ok: true, r: { names: [{ name: 'a', kind: 'file' }], more: true } });
    await settle();
    say({ a: 4, ok: true, r: { names: [{ name: 'a', kind: 'file' }], more: true } });
    expect(await looped).toBe('failed');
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

const output = (run: number, text: string, stream = 'stdout') => ({ o: run, s: stream, d: Buffer.from(text).toString('base64') });

test('a program waits for its own timeout plus a margin, and its output is joined in order', async () => {
    const { guest, say, settle, sent, clock } = await readyGuest();
    const run = guest.spawn(['git', '--version'], { cwd: '/work', timeoutMs: 60_000 });

    await settle();
    expect(sent[0]!.args).toMatchObject({ argv: ['git', '--version'], cwd: '/work', timeoutMs: 60_000, stdin: 'none' });
    clock.advance(60_000);
    say(output(1, 'git '));
    say(output(1, 'careful', 'stderr'));
    say(output(1, 'version 2'));
    say(output(9, 'of no run'));
    say({ a: 1, ok: true, r: { code: 0, truncated: false } });

    const result = await run;

    expect(result.code).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toBe('git version 2');
    expect(result.stderr).toBe('careful');
});

test('a program without a deadline is never given up on, and takes no place from other calls', async () => {
    const { guest, say, settle, sent, clock } = await readyGuest();
    const runs = Array.from({ length: GUEST_MAX_UNBOUNDED_RUNS }, () => guest.spawn(['git', 'push'], { cwd: '/work', timeoutMs: null }));
    const stat = guest.stat('/work');

    await settle();
    expect(sent).toHaveLength(GUEST_MAX_UNBOUNDED_RUNS + 1);
    say({ a: GUEST_MAX_UNBOUNDED_RUNS + 1, ok: true, r: FILE });
    await stat;
    clock.advance(24 * 60 * 60_000);
    runs.forEach((_, i) => say({ a: i + 1, ok: true, r: { code: 0, truncated: false } }));
    expect((await Promise.all(runs)).every(({ code }) => code === 0)).toBe(true);

    const next = guest.spawn(['git', 'push'], { cwd: '/work', timeoutMs: null });

    await settle();
    say({ a: sent.at(-1)!.q, ok: true, r: { code: 0, truncated: false } });
    expect((await next).code).toBe(0);
});

test('a program past the limit waits for the end of another, and a cancel takes it out of the queue', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const push = (branch: string, signal?: AbortSignal) => guest.spawn(['git', 'push', branch], { cwd: '/work', timeoutMs: null, signal });
    const running = Array.from({ length: GUEST_MAX_UNBOUNDED_RUNS }, (_, i) => push(`running-${i}`));
    const controller = new AbortController();
    const canceled = codeOf(push('canceled', controller.signal));
    const next = push('next');
    const last = codeOf(push('last'));

    await settle();
    expect(sent).toHaveLength(GUEST_MAX_UNBOUNDED_RUNS);
    controller.abort();
    expect(await canceled).toBe('canceled');

    say({ a: 1, ok: true, r: { code: 0, truncated: false } });
    await running[0];
    await settle();
    expect(sent).toHaveLength(GUEST_MAX_UNBOUNDED_RUNS + 1);
    expect(sent.at(-1)!.args.argv).toEqual(['git', 'push', 'next']);
    say({ a: sent.at(-1)!.q, ok: false, e: { code: 'not-started', message: 'no git' } });
    expect(await codeOf(next)).toBe('not-started');

    // One that still waits when the guest ends hears why, like those that ran.
    guest.end();
    expect(await last).toBe('ended');
    expect(await Promise.all(running.slice(1).map(codeOf))).toEqual(running.slice(1).map(() => 'ended'));
});

test('refuses a timeout no timer can hold instead of ending the program at once', async () => {
    const { guest, sent } = await readyGuest();

    expect(await codeOf(guest.spawn(['git', 'log'], { cwd: '/work', timeoutMs: 2 ** 31 }))).toBe('failed');
    expect(await codeOf(guest.spawn([], { cwd: '/work', timeoutMs: null }))).toBe('not-started');
    expect(sent).toHaveLength(0);
});

test('a cancel goes past calls that wait, and the run ends with what became of the program', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const controller = new AbortController();
    const run = guest.spawn(['git', 'push'], { cwd: '/work', timeoutMs: null, signal: controller.signal });
    const waiting = Array.from({ length: GUEST_MAX_IN_FLIGHT + 1 }, () => codeOf(guest.stat('/work')));

    await settle();
    controller.abort();
    expect(sent.at(-1)).toMatchObject({ op: 'kill', args: { run: 1 } });
    say({ a: sent.at(-1)!.q, ok: true, r: null });
    say({ a: 1, ok: true, r: { code: 143, truncated: false } });
    expect((await run).code).toBe(143);

    // One canceled in the queue is never started.
    const queued = new AbortController();
    const canceled = codeOf(guest.spawn(['git', 'log'], { cwd: '/work', timeoutMs: 1000, signal: queued.signal }));

    queued.abort();
    say({ a: 2, ok: true, r: FILE });
    say({ a: 3, ok: true, r: FILE });
    expect(await canceled).toBe('canceled');
    expect(sent.filter(({ op }) => op === 'run')).toHaveLength(1);
    guest.end();
    await Promise.all(waiting);
});

test('feeds a program its input piece by piece', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const run = guest.spawn(['git', 'apply'], { cwd: '/work', timeoutMs: null, stdin: new Uint8Array(1.5 * GUEST_CHUNK) });

    await settle();
    expect(sent.map(({ op }) => op)).toEqual(['run', 'feed']);
    say({ a: 2, ok: true, r: null });
    await settle();
    say({ a: 3, ok: true, r: null });
    say({ a: 1, ok: true, r: { code: 0, truncated: false } });
    await run;

    const pieces = sent
        .filter(({ op }) => op === 'feed')
        .map(({ args }) => ({ run: args.run, last: args.last, bytes: Buffer.from(args.d as string, 'base64').length }));

    expect(pieces).toEqual([
        { run: 1, last: false, bytes: GUEST_CHUNK },
        { run: 1, last: true, bytes: GUEST_CHUNK / 2 }
    ]);
});

test('holds calls past the cap until an answer makes room', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const calls = Array.from({ length: GUEST_MAX_IN_FLIGHT + 2 }, (_, i) => guest.stat(`/work/${i}`));

    await settle();
    expect(sent).toHaveLength(GUEST_MAX_IN_FLIGHT);
    say({ a: 1, ok: true, r: FILE });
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
    say({ a: 1, ok: true, r: { ...FILE, kind: 'directory' } });
    expect((await stat).kind).toBe('directory');
});

test('tells a watch what changed, and stops it in the guest when it is disposed', async () => {
    const { guest, say, settle, sent } = await readyGuest();
    const seen: FsBurst[] = [];
    const ends: string[] = [];
    const unwatch = guest.watch('/work', { recursive: true }, { onChange: (burst) => seen.push(burst), onEnd: (error) => ends.push(error.code) });
    const changes = [
        { path: '/work/a.ts', kind: 'changed' as const },
        { path: '/work/b.ts', kind: 'removed' as const }
    ];

    await settle();
    expect(sent[0]).toEqual({ q: 1, op: 'watch', args: { id: 1, root: '/work', recursive: true } });
    say({ a: 1, ok: true, r: null });
    say({ w: 1, changes });
    say({ w: 1, overflow: true });
    say({ w: 1, changes: [{ path: '/etc/passwd', kind: 'changed' }] });
    await settle();
    expect(seen).toEqual([{ kind: 'paths', changes }, { kind: 'overflow' }, { kind: 'overflow' }]);

    unwatch();
    unwatch();
    await settle();
    expect(sent.slice(1)).toEqual([{ q: 2, op: 'unwatch', args: { id: 1 } }]);
    say({ w: 1, changes });
    guest.end();
    await settle();
    expect(seen).toHaveLength(3);
    expect(ends).toEqual([]);
});

test('a watch that is refused, breaks or loses its guest ends once for its owner', async () => {
    const { guest, say, settle } = await readyGuest();
    const ends: string[] = [];
    const watch = (root: string) => guest.watch(root, { recursive: true }, { onChange: () => undefined, onEnd: (error) => ends.push(`${root} ${error.code}`) });

    watch('/gone');
    watch('/breaks');
    watch('/kept');
    watch('/starting');
    await settle();
    say({ a: 1, ok: false, e: { code: 'not-found', message: '/gone is not there' } });
    say({ a: 2, ok: true, r: null });
    say({ a: 3, ok: true, r: null });
    say({ w: 2, end: { code: 'failed', message: 'no more watches' } });
    await settle();
    expect(ends).toEqual(['/gone not-found', '/breaks failed']);
    guest.end();
    await settle();
    expect(ends.slice(2)).toEqual(['/kept ended', '/starting ended']);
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

test('a guest gets the time to leave by itself before its exec is signaled', async () => {
    const { guest, clock, stdinEnded, signals } = await readyGuest();

    guest.end();
    expect(stdinEnded()).toBe(true);
    clock.advance(GUEST_LEAVE_MS - 1);
    expect(signals).toEqual([]);
    clock.advance(1);
    expect(signals).toEqual(['SIGTERM']);
});

test('a guest stuck past its SIGTERM is killed, and one that left on it is not', async () => {
    const stuck = await readyGuest();

    stuck.guest.end();
    stuck.clock.advance(GUEST_LEAVE_MS);
    stuck.clock.advance(GUEST_KILL_MS - 1);
    expect(stuck.signals).toEqual(['SIGTERM']);
    stuck.clock.advance(1);
    expect(stuck.signals).toEqual(['SIGTERM', 'SIGKILL']);

    const left = await readyGuest();

    left.guest.end();
    left.clock.advance(GUEST_LEAVE_MS);
    left.exit(0);
    left.clock.advance(GUEST_KILL_MS);
    expect(left.signals).toEqual(['SIGTERM']);
});

test('an exec that ended is not signaled, and one that never answered is at once', async () => {
    const left = await readyGuest();

    left.guest.end();
    left.exit(0);
    left.clock.advance(GUEST_LEAVE_MS);
    expect(left.signals).toEqual([]);

    const silent = guestWith();

    silent.guest.end();
    expect(silent.signals).toEqual(['SIGTERM']);
    silent.clock.advance(GUEST_KILL_MS);
    expect(silent.signals).toEqual(['SIGTERM', 'SIGKILL']);
    await silent.guest.ended.catch(() => undefined);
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
    const guest = await startGuestFs({
        place: BOX,
        prefix: ['ssh', 'host'],
        joinsArguments: true,
        roots: ['/work/app'],
        closed: ['/account'],
        spawn,
        env: {},
        cwd: '/'
    });

    expect(command.slice(0, 2)).toEqual(['ssh', 'host']);
    expect(command).toHaveLength(3);
    expect(command[2]).toContain("'ruimte-fs'");
    expect(command[2]).toContain(`'{"roots":["/work/app"],"closed":["/account"]}'`);
    guest.end();
});
