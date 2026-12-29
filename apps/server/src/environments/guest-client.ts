import { posix, win32 } from 'node:path';
import { SYSTEM_WATCH, type Schedule } from '@adecore/agents';
import type { SpawnChatProcess } from '@adecore/agents/chat';
import {
    ProjectFsError,
    READ_CHUNK,
    SPAWN_TIMEOUT_MS,
    type FsEntry,
    type FsErrorCode,
    type FsStat,
    type ListOptions,
    type ProjectFs,
    type RunOptions,
    type SpawnOptions,
    type SpawnResult,
    type Unwatch,
    type WriteOptions
} from '../disk/project-fs.ts';
import { insideCommand } from './boot.ts';
import { guestArgs } from './guest.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

/*
 * The machine's half of the file guest (`guest.ts`, role `fs`): one long-lived exec inside an environment that answers
 * the `ProjectFs` calls over its stdio, so a git run or a read costs no exec of its own. Like the relay it is never
 * started again by itself: once it ends every call fails with the reason, and whoever holds it starts a new one.
 */

// How long the guest may take to say it answers; an exec that never does would otherwise hold its caller forever.
export const GUEST_READY_TIMEOUT_MS = 20_000;

// Below the machine's answer timeout, so a person reads this reason and not the client's.
export const GUEST_OP_TIMEOUT_MS = 20_000;

// A spawn may take its own time; the guest stops it then, and this margin lets its answer come back first.
const SPAWN_MARGIN_MS = 5_000;

// The guest keeps its lines below this; a longer one is a guest gone wrong, not one to buffer.
export const GUEST_MAX_LINE = 4 * 1024 * 1024;

// What one environment's files ask at once; the rest wait their turn, so a tree expand cannot starve a save.
export const GUEST_MAX_IN_FLIGHT = 32;

// A write above this goes in pieces: a request line holds its bytes in base64, a third more.
const WRITE_CHUNK = 1024 * 1024;

// How long a guest that never answered waits for what it said, before it gives the reason without it.
const STDERR_WAIT_MS = 1_000;

interface Reply {
    a: number;
    ok: boolean;
    r?: unknown;
    e?: { code?: string; message?: string };
}

interface Pending {
    id: number;
    line: string;
    resolve(value: unknown): void;
    reject(error: ProjectFsError): void;
    cancelTimer: () => void;
    sent: boolean;
    done: boolean;
    /* False for a person's command, which may run for days and so holds no place among the calls in flight. */
    counted: boolean;
    onOutput?: (chunk: Uint8Array) => void;
}

const CODES = new Set<FsErrorCode>(['not-found', 'outside-root', 'exists', 'not-a-directory', 'timeout', 'failed', 'ended']);

function codeOf(code: unknown): FsErrorCode {
    return CODES.has(code as FsErrorCode) ? (code as FsErrorCode) : 'failed';
}

function base64(bytes: Uint8Array): string {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function frameOf(line: string): Record<string, unknown> | null {
    try {
        const frame: unknown = JSON.parse(line);

        return typeof frame === 'object' && frame !== null && !Array.isArray(frame) ? (frame as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

export interface GuestFsOptions {
    /* `<environment>/<instance>`. */
    key: string;
    /* The whole argv on the machine: the exec prefix with the guest after it. */
    command: readonly string[];
    /* Where the exec client runs on the machine. */
    cwd: string;
    env: Record<string, string>;
    spawn: SpawnChatProcess;
    schedule?: Schedule;
}

export class GuestFs implements ProjectFs {
    readonly key: string;
    /* Settles once the guest answers; rejects with why when it ends first or takes too long. */
    readonly ready: Promise<void>;
    /* Settles with the reason once the guest ended, by itself or by `end`. */
    readonly ended: Promise<string>;
    private flavor: typeof posix | typeof win32 = posix;
    private process: ChatProcess | null = null;
    private readonly schedule: Schedule;
    private readonly answering = Promise.withResolvers<void>();
    private readonly ending = Promise.withResolvers<string>();
    private readonly pending = new Map<number, Pending>();
    private readonly queue: Pending[] = [];
    private readonly watchers = new Map<number, (paths: string[]) => void>();
    private cancelReady: () => void = () => undefined;
    private inFlight = 0;
    private nextId = 1;
    private nextWatch = 1;
    private isReady = false;
    private reason: string | null = null;

    constructor(options: GuestFsOptions) {
        this.key = options.key;
        this.schedule = options.schedule ?? SYSTEM_WATCH.schedule;
        this.ready = this.answering.promise;
        this.ended = this.ending.promise;
        // Nobody may wait on `ready`, as when a caller only reads `ended`; its rejection is told there too.
        this.ready.catch(() => undefined);

        const spawned = options.spawn({
            command: [...options.command],
            cwd: options.cwd,
            env: options.env,
            onExit: (code) => this.close(`the file guest ended with ${code ?? 'a signal'}`),
            onError: (error) => this.close(error.message)
        });

        this.process = spawned;
        if (this.reason !== null) {
            this.stopProcess();

            return;
        }
        this.cancelReady = this.schedule(() => this.close('the file guest did not start in time'), GUEST_READY_TIMEOUT_MS);
        this.readFrames(spawned).then(
            () => this.close('the file guest stopped answering'),
            (e: unknown) => this.close(e instanceof Error ? e.message : String(e))
        );
    }

    get path(): typeof posix | typeof win32 {
        return this.flavor;
    }

    /* Why it ended, or null while it runs. */
    get endReason(): string | null {
        return this.reason;
    }

    /* Ends it from the machine's side. */
    end(): void {
        this.close('it was ended');
    }

    /* Widens the folders the guest may touch, as a project opens at a new path inside; the machine never narrows them. */
    async allow(roots: readonly string[]): Promise<void> {
        await this.call('allow', { roots: [...roots] });
    }

    stat(path: string): Promise<FsStat> {
        return this.call('stat', { p: path }) as Promise<FsStat>;
    }

    lstat(path: string): Promise<FsStat> {
        return this.call('lstat', { p: path }) as Promise<FsStat>;
    }

    realpath(path: string): Promise<string> {
        return this.call('realpath', { p: path }) as Promise<string>;
    }

    async read(path: string, options: { offset?: number; length?: number } = {}): Promise<Uint8Array> {
        const length = Math.max(0, Math.min(options.length ?? READ_CHUNK, READ_CHUNK));
        const data = await this.call('read', { p: path, offset: options.offset ?? 0, length });

        return new Uint8Array(Buffer.from(String(data), 'base64'));
    }

    list(dir: string, options: ListOptions = {}): Promise<FsEntry[]> {
        return this.call('list', { p: dir, depth: options.depth, hidden: options.hidden, limit: options.limit }) as Promise<FsEntry[]>;
    }

    async write(path: string, bytes: Uint8Array, options: WriteOptions): Promise<void> {
        if (bytes.byteLength <= WRITE_CHUNK) {
            await this.call('write', { p: path, d: base64(bytes), atomic: options.atomic, mode: options.mode });

            return;
        }

        // In pieces into a temporary file beside it and one rename, so even a non-atomic write never shows half.
        const name = this.flavor.basename(path);
        const temp = this.flavor.join(this.flavor.dirname(path), `.${name}.ruimte-${Math.random().toString(36).slice(2)}.tmp`);
        const mode =
            options.mode ??
            (await this.stat(path).then(
                (stats) => stats.mode,
                () => undefined
            ));

        try {
            await this.call('write', { p: temp, d: base64(bytes.subarray(0, WRITE_CHUNK)), atomic: false, mode });
            for (let offset = WRITE_CHUNK; offset < bytes.byteLength; offset += WRITE_CHUNK) {
                await this.call('append', { p: temp, d: base64(bytes.subarray(offset, offset + WRITE_CHUNK)) });
            }
            await this.call('rename', { a: temp, b: path });
        } catch (error) {
            try {
                await this.call('delete', { p: temp });
            } catch {
                // The write's own failure is the one to report; a temporary file that never came is no news.
            }
            throw error;
        }
    }

    async mkdir(path: string, options: { recursive: boolean }): Promise<void> {
        await this.call('mkdir', { p: path, recursive: options.recursive });
    }

    async rename(from: string, to: string, options: { noReplace?: boolean } = {}): Promise<void> {
        await this.call('rename', { a: from, b: to, noReplace: options.noReplace === true });
    }

    async delete(path: string): Promise<void> {
        await this.call('delete', { p: path });
    }

    async deleteTree(path: string): Promise<void> {
        await this.call('deleteTree', { p: path });
    }

    watch(root: string, options: { recursive: boolean }, onChange: (paths: string[]) => void): Unwatch {
        const id = this.nextWatch++;
        let stopped = false;
        let started = false;

        this.watchers.set(id, onChange);
        this.call('watch', { id, root, recursive: options.recursive }).then(
            () => {
                started = true;
                if (stopped) {
                    this.unwatch(id);
                }
            },
            () => {
                // A root that is not there or not shared has nothing to watch; the caller reads it on its own.
                this.watchers.delete(id);
            }
        );

        return () => {
            if (stopped) {
                return;
            }
            stopped = true;
            this.watchers.delete(id);
            if (started) {
                this.unwatch(id);
            }
        };
    }

    async spawn(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
        const timeoutMs = options.timeoutMs ?? SPAWN_TIMEOUT_MS;
        const stdin = options.stdin === undefined ? undefined : base64(typeof options.stdin === 'string' ? Buffer.from(options.stdin) : options.stdin);
        const result = (await this.call(
            'spawn',
            { argv: [...argv], cwd: options.cwd, env: options.env, stdin, timeoutMs, maxBytes: options.maxBytes },
            timeoutMs + SPAWN_MARGIN_MS
        )) as { code: number; stdout: string; stderr: string };

        return { code: result.code, stdout: new Uint8Array(Buffer.from(result.stdout, 'base64')), stderr: result.stderr };
    }

    /* No timer on this side either: the command ends when it ends, and only the guest ending ends the wait. */
    async run(argv: readonly string[], options: RunOptions): Promise<number> {
        const result = (await this.call('run', { argv: [...argv], cwd: options.cwd, env: options.env }, null, options.onOutput)) as { code: number };

        return result.code;
    }

    private unwatch(id: number): void {
        this.call('unwatch', { id }).catch(() => {
            // A guest that ended took its watch with it.
        });
    }

    private call(
        op: string,
        args: Record<string, unknown>,
        timeoutMs: number | null = GUEST_OP_TIMEOUT_MS,
        onOutput?: (chunk: Uint8Array) => void
    ): Promise<unknown> {
        if (this.reason !== null) {
            return Promise.reject(new ProjectFsError('ended', this.reason));
        }

        const id = this.nextId++;
        const line = `${JSON.stringify({ q: id, op, args })}\n`;

        if (line.length >= GUEST_MAX_LINE) {
            return Promise.reject(new ProjectFsError('failed', `the ${op} request is too large for the file guest`));
        }

        const { promise, resolve, reject } = Promise.withResolvers<unknown>();
        const pending: Pending = { id, line, resolve, reject, cancelTimer: () => undefined, sent: false, done: false, counted: timeoutMs !== null, onOutput };

        // The wait counts from the call, so time in the queue is part of it.
        if (timeoutMs !== null) {
            pending.cancelTimer = this.schedule(
                () => this.settle(pending, new ProjectFsError('timeout', `the file guest did not answer ${op} in time`)),
                timeoutMs
            );
        }
        this.pending.set(id, pending);
        this.queue.push(pending);
        this.pump();

        return promise;
    }

    private pump(): void {
        while (this.isReady && this.reason === null && this.queue.length > 0) {
            const index = this.inFlight < GUEST_MAX_IN_FLIGHT ? 0 : this.queue.findIndex((candidate) => !candidate.counted || candidate.done);

            if (index < 0) {
                return;
            }

            const [next] = this.queue.splice(index, 1);

            if (next.done) {
                continue;
            }
            next.sent = true;
            if (next.counted) {
                this.inFlight++;
            }
            this.process?.stdin.write(next.line);
        }
    }

    /* Ends one call. A call that timed out keeps its place in flight until the guest answers it, so a guest stuck on it gets no more. */
    private settle(pending: Pending, error: ProjectFsError | null, value?: unknown): void {
        if (pending.done) {
            return;
        }
        pending.done = true;
        pending.cancelTimer();
        if (!pending.sent) {
            this.pending.delete(pending.id);
        }
        if (error === null) {
            pending.resolve(value);
        } else {
            pending.reject(error);
        }
    }

    private answer(reply: Reply): void {
        const pending = this.pending.get(reply.a);

        if (pending === undefined) {
            return;
        }
        this.pending.delete(reply.a);
        if (pending.sent && pending.counted) {
            this.inFlight--;
        }
        if (reply.ok) {
            this.settle(pending, null, reply.r);
        } else {
            this.settle(pending, new ProjectFsError(codeOf(reply.e?.code), reply.e?.message ?? 'the file guest refused it'));
        }
        this.pump();
    }

    private receive(frame: Record<string, unknown>): void {
        if (this.reason !== null) {
            return;
        }
        if (frame.ready === true) {
            if (this.isReady) {
                return;
            }
            this.isReady = true;
            this.flavor = frame.platform === 'win32' ? win32 : posix;
            this.cancelReady();
            this.answering.resolve();
            this.pump();

            return;
        }
        if (typeof frame.a === 'number' && typeof frame.ok === 'boolean') {
            this.answer(frame as unknown as Reply);

            return;
        }
        if (typeof frame.o === 'number' && typeof frame.d === 'string') {
            const pending = this.pending.get(frame.o);

            if (pending !== undefined && !pending.done) {
                pending.onOutput?.(new Uint8Array(Buffer.from(frame.d, 'base64')));
            }

            return;
        }
        if (typeof frame.w === 'number' && Array.isArray(frame.paths)) {
            this.watchers.get(frame.w)?.(frame.paths.filter((path): path is string => typeof path === 'string'));
        }
    }

    private close(reason: string): void {
        if (this.reason !== null) {
            return;
        }
        this.reason = reason;
        this.stopProcess();
        this.cancelReady();
        this.watchers.clear();
        this.queue.length = 0;
        for (const pending of this.pending.values()) {
            this.settle(pending, new ProjectFsError('ended', reason));
        }
        this.pending.clear();
        this.inFlight = 0;
        if (this.isReady) {
            this.ending.resolve(reason);

            return;
        }
        void this.stderrTail().then((tail) => {
            const told = tail === '' ? reason : `${reason}: ${tail}`;

            this.answering.reject(new Error(told));
            this.ending.resolve(told);
        });
    }

    /* An exec that hangs would hold its pipes open, and with them the reason. */
    private stopProcess(): void {
        this.process?.stdin.end();
        this.process?.kill('SIGTERM');
    }

    /* What the guest said before it ended, such as that the environment has no `node`, waited for briefly. */
    private async stderrTail(): Promise<string> {
        const stderr = this.process?.stderr;

        if (stderr === undefined) {
            return '';
        }

        let cancel: () => void = () => undefined;
        const gaveUp = new Promise<string>((done) => {
            cancel = this.schedule(() => done(''), STDERR_WAIT_MS);
        });
        const said = new Response(stderr).text().then(
            (text) => text.trim().split('\n').slice(-3).join(' '),
            () => ''
        );

        return await Promise.race([said, gaveUp]).finally(() => cancel());
    }

    private async readFrames(process: ChatProcess): Promise<void> {
        const decoder = new TextDecoder();
        let buffered = '';

        for await (const chunk of process.stdout) {
            const from = buffered.length;

            buffered += decoder.decode(chunk, { stream: true });
            let end = buffered.indexOf('\n', from);

            while (end >= 0) {
                const frame = frameOf(buffered.slice(0, end));

                buffered = buffered.slice(end + 1);
                if (frame !== null) {
                    this.receive(frame);
                }
                end = buffered.indexOf('\n');
            }
            if (buffered.length > GUEST_MAX_LINE) {
                throw new Error('the file guest sent a line too long');
            }
        }
    }
}

export interface StartGuestFsOptions {
    key: string;
    /* The provider's exec prefix without a tty. */
    prefix: readonly string[];
    joinsArguments: boolean;
    /* The folders inside the guest may touch: the projects' paths and their worktree root. */
    roots: readonly string[];
    spawn: SpawnChatProcess;
    env: Record<string, string>;
    /* Where the exec client runs on the machine. */
    cwd: string;
    schedule?: Schedule;
}

/* Starts the file guest inside and settles once it answers, or rejects with why it did not. */
export async function startGuestFs(options: StartGuestFsOptions): Promise<GuestFs> {
    const guest = new GuestFs({
        key: options.key,
        command: insideCommand(options.prefix, guestArgs('ruimte-fs', 'fs', JSON.stringify(options.roots)), options.joinsArguments),
        cwd: options.cwd,
        env: options.env,
        spawn: options.spawn,
        schedule: options.schedule
    });

    await guest.ready;

    return guest;
}
