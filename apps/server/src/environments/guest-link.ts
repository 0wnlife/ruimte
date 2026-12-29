import { SYSTEM_WATCH, type Schedule } from '@adecore/agents';
import type { SpawnChatProcess } from '@adecore/agents/chat';
import type { z } from 'zod';
import { ProjectFsError } from '../disk/fs-error.ts';
import { errorText } from '../error-text.ts';
import { guestFrameOf, type GuestFrame } from './guest-frames.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

// How long the guest may take to say it answers; an exec that never does would otherwise hold its caller forever.
export const GUEST_READY_TIMEOUT_MS = 20_000;

// Below the machine's answer timeout, so a person reads this reason and not the client's.
export const GUEST_OP_TIMEOUT_MS = 20_000;

// The guest keeps its lines below this; a longer one is a guest gone wrong, not one to buffer.
export const GUEST_MAX_LINE = 4 * 1024 * 1024;

// What one environment's files ask at once; the rest wait their turn, so a tree expand cannot starve a save.
export const GUEST_MAX_IN_FLIGHT = 32;

// How long a guest that never answered waits for what it said, before it gives the reason without it.
const STDERR_WAIT_MS = 1_000;

// How long a guest that answered has to leave by itself once its input ended: it gives the programs it runs two seconds.
export const GUEST_LEAVE_MS = 3_000;

// How long it has after SIGTERM, which it only hears between two file operations: one that hangs, as on a dead mount, takes a SIGKILL.
export const GUEST_KILL_MS = 3_000;

/* A frame the guest sends by itself, for a program or a watch that goes on. */
export type GuestEvent = Exclude<GuestFrame, { kind: 'ready' | 'answer' | 'refusal' }>;

export interface CallOptions {
    /* How long the answer may take, the wait in the queue included; null waits as long as the guest lives. */
    timeoutMs: number | null;
    /* Goes past the queue and takes no place in flight: for what ends with something outside the guest, or ends that. */
    direct?: boolean;
    /* Takes the call back with `canceled` while it waits in the queue. Once the guest has it, this does nothing. */
    signal?: AbortSignal;
    /* Told once the guest was sent the call, before anything comes back, with the id its own frames about it carry. */
    onSend?(id: number): void;
}

export interface GuestListener {
    onEvent(event: GuestEvent): void;
    /* Told once, after which every call fails with it. */
    onEnd?(error: ProjectFsError): void;
}

interface Pending {
    line: string;
    options: CallOptions;
    settle(answer: { result: unknown } | { error: ProjectFsError }): void;
    /* Whether it holds one of the places in flight, until the guest answers it. */
    inFlight: boolean;
    /* A call that ran out of time is over for its caller, while a guest stuck on it still gets no more. */
    over: boolean;
}

/* An answer that cannot be true, so nothing is taken from it. */
export function notAsked(op: string): ProjectFsError {
    return new ProjectFsError('failed', `The file guest answered ${op} with something else than it was asked.`);
}

export interface GuestLinkOptions {
    /* The whole argv on the machine: the exec prefix with the guest after it. */
    command: readonly string[];
    /* Where the exec client runs on the machine. */
    cwd: string;
    env: Record<string, string>;
    spawn: SpawnChatProcess;
    schedule?: Schedule;
}

/*
 * The exec that holds a file guest: its life, and the calls that go over its stdio. Like the relay it is never started
 * again by itself: once it ends every call fails with the reason, and whoever holds it starts a new one.
 */
export class GuestLink {
    /* Settles with the platform once the guest answers; rejects with why when it ends first or takes too long. */
    readonly ready: Promise<string>;
    /* Settles with the reason once the guest ended, by itself or by `end`. */
    readonly ended: Promise<string>;
    private readonly schedule: Schedule;
    private readonly answering = Promise.withResolvers<string>();
    private readonly ending = Promise.withResolvers<string>();
    private readonly pending = new Map<number, Pending>();
    private readonly queue: number[] = [];
    private readonly listeners: GuestListener[] = [];
    private process: ChatProcess | null = null;
    private cancelReady: () => void = () => undefined;
    private cancelStop: () => void = () => undefined;
    private hasExited = false;
    private inFlight = 0;
    private nextId = 1;
    private isReady = false;
    private reason: string | null = null;

    constructor(options: GuestLinkOptions) {
        this.schedule = options.schedule ?? SYSTEM_WATCH.schedule;
        this.ready = this.answering.promise;
        this.ended = this.ending.promise;
        // Nobody may wait on `ready`, as when a caller only reads `ended`; its rejection is told there too.
        this.ready.catch(() => undefined);

        const spawned = options.spawn({
            command: [...options.command],
            cwd: options.cwd,
            env: options.env,
            onExit: (code) => {
                this.hasExited = true;
                this.cancelStop();
                this.end(`the file guest ended with ${code ?? 'a signal'}`);
            },
            onError: (error) => this.end(error.message)
        });

        this.process = spawned;
        if (this.reason !== null) {
            this.stopProcess();

            return;
        }
        this.cancelReady = this.schedule(() => this.end('the file guest did not start in time'), GUEST_READY_TIMEOUT_MS);
        this.readFrames(spawned).then(
            () => this.end('the file guest stopped answering'),
            (e: unknown) => this.end(errorText(e))
        );
    }

    /* Why it ended, or null while it runs. */
    get endReason(): string | null {
        return this.reason;
    }

    listen(listener: GuestListener): void {
        this.listeners.push(listener);
    }

    /* Asks the guest one operation. Its answer has to have the shape of `result`, or the call fails. */
    async call<Result extends z.ZodType>(
        op: string,
        args: Record<string, unknown>,
        result: Result,
        options: CallOptions = { timeoutMs: GUEST_OP_TIMEOUT_MS }
    ): Promise<z.output<Result>> {
        const parsed = result.safeParse(await this.ask(op, args, options));

        if (!parsed.success) {
            throw notAsked(op);
        }

        return parsed.data;
    }

    end(reason: string): void {
        if (this.reason !== null) {
            return;
        }
        this.reason = reason;
        this.stopProcess();
        this.cancelReady();

        const error = new ProjectFsError('ended', reason);

        for (const listener of this.listeners) {
            listener.onEnd?.(error);
        }
        this.queue.length = 0;
        for (const pending of this.pending.values()) {
            pending.settle({ error });
        }
        this.pending.clear();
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

    private ask(op: string, args: Record<string, unknown>, options: CallOptions): Promise<unknown> {
        if (this.reason !== null) {
            return Promise.reject(new ProjectFsError('ended', this.reason));
        }

        const id = this.nextId++;
        const line = `${JSON.stringify({ q: id, op, args })}\n`;

        if (line.length >= GUEST_MAX_LINE) {
            return Promise.reject(new ProjectFsError('too-large', `The ${op} request is too large for the file guest.`));
        }

        const { promise, resolve, reject } = Promise.withResolvers<unknown>();
        let cancelTimer = (): void => undefined;
        const pending: Pending = {
            line,
            options,
            inFlight: false,
            over: false,
            settle: (answer) => {
                if (pending.over) {
                    return;
                }
                pending.over = true;
                cancelTimer();
                if ('error' in answer) {
                    reject(answer.error);
                } else {
                    resolve(answer.result);
                }
            }
        };

        if (options.timeoutMs !== null) {
            cancelTimer = this.schedule(
                () => pending.settle({ error: new ProjectFsError('timeout', `The file guest did not answer ${op} in time.`) }),
                options.timeoutMs
            );
        }
        this.pending.set(id, pending);
        if (options.direct === true && this.isReady) {
            this.send(id, pending);
        } else {
            this.queue.push(id);
            this.pump();
        }

        return promise;
    }

    private pump(): void {
        while (this.isReady && this.reason === null && this.inFlight < GUEST_MAX_IN_FLIGHT) {
            const id = this.queue.shift();

            if (id === undefined) {
                return;
            }

            const next = this.pending.get(id);

            if (next === undefined) {
                continue;
            }
            if (next.options.signal?.aborted === true) {
                next.settle({ error: new ProjectFsError('canceled', 'It was canceled before it started.') });
            }
            if (next.over) {
                // It was never sent, so no answer comes to drop it.
                this.pending.delete(id);
                continue;
            }
            if (next.options.direct !== true) {
                next.inFlight = true;
                this.inFlight++;
            }
            this.send(id, next);
        }
    }

    private send(id: number, { line, options }: Pending): void {
        this.process?.stdin.write(line);
        options.onSend?.(id);
    }

    private answered(id: number, answer: { result: unknown } | { error: ProjectFsError }): void {
        const pending = this.pending.get(id);

        if (pending === undefined) {
            return;
        }
        this.pending.delete(id);
        if (pending.inFlight) {
            this.inFlight--;
        }
        pending.settle(answer);
        this.pump();
    }

    private receive(frame: GuestFrame): void {
        if (this.reason !== null) {
            return;
        }

        switch (frame.kind) {
            case 'ready':
                if (!this.isReady) {
                    this.isReady = true;
                    this.cancelReady();
                    this.answering.resolve(frame.platform);
                    this.pump();
                }
                break;
            case 'answer':
                this.answered(frame.id, { result: frame.result });
                break;
            case 'refusal':
                this.answered(frame.id, { error: frame.error });
                break;
            default:
                for (const listener of this.listeners) {
                    listener.onEvent(frame);
                }
        }
    }

    /*
     * The end of its input is what lets the guest end its programs and remove its temporary files, so the signal comes
     * after that. One that never answered has nothing to leave behind, and an exec that hangs would hold its pipes
     * open, and with them the reason.
     */
    private stopProcess(): void {
        const process = this.process;

        process?.stdin.end();
        if (this.hasExited) {
            return;
        }

        const signal = (): void => {
            this.cancelStop = this.schedule(() => process?.kill('SIGKILL'), GUEST_KILL_MS);
            process?.kill('SIGTERM');
        };

        if (this.isReady) {
            this.cancelStop = this.schedule(signal, GUEST_LEAVE_MS);
        } else {
            signal();
        }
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
                const frame = guestFrameOf(buffered.slice(0, end));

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
