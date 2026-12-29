import { ProjectFsError } from '../disk/fs-error.ts';
import { KILL_AFTER_MS, MAX_TIMEOUT_MS, type RunOptions, type RunResult } from '../disk/project-fs.ts';
import { RESULTS } from './guest-frames.ts';
import type { GuestLink } from './guest-link.ts';

/*
 * The programs a file guest runs. The guest keeps their deadline and their limits; here their output is handed on,
 * their input goes over piece by piece, and an abort becomes the guest's own stop.
 */

// Runs without a deadline take no place among the calls, so a push that waits on a network never holds up a read. They
// have this limit instead, since each is a process inside that nothing else ends; the rest wait their turn.
export const GUEST_MAX_UNBOUNDED_RUNS = 64;

// How long the guest may take to answer after it stopped a program on its own deadline.
const RUN_MARGIN_MS = 7_000;

// A request line holds its bytes in base64, a third more.
export const GUEST_CHUNK = 1024 * 1024;

export function base64(bytes: Uint8Array): string {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function canceled(program: string): ProjectFsError {
    return new ProjectFsError('canceled', `${program} was canceled before it started.`);
}

function refuseCanceled(program: string, signal: AbortSignal | undefined): void {
    if (signal?.aborted === true) {
        throw canceled(program);
    }
}

export class GuestRuns {
    private readonly link: GuestLink;
    private readonly outputs = new Map<number, RunOptions['onOutput']>();
    private unbounded = 0;
    /* The runs without a deadline that wait for a place, first come first. */
    private readonly waiting: Array<() => void> = [];

    constructor(link: GuestLink) {
        this.link = link;
        link.listen({
            onEvent: (event) => {
                if (event.kind === 'output') {
                    this.outputs.get(event.run)?.(event.chunk, event.stream);
                }
            }
        });
    }

    async run(argv: readonly string[], options: RunOptions): Promise<RunResult> {
        const [program] = argv;
        const { timeoutMs, signal } = options;

        if (program === undefined) {
            throw new ProjectFsError('not-started', 'There is nothing to run.');
        }
        refuseCanceled(program, signal);
        if (timeoutMs !== null) {
            if (!(timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
                throw new ProjectFsError('failed', `${program} cannot be given ${timeoutMs} ms.`);
            }

            return await this.start(argv, options);
        }
        if (this.unbounded < GUEST_MAX_UNBOUNDED_RUNS) {
            this.unbounded++;
        } else {
            await this.place(program, signal);
        }
        try {
            // Canceled between the end that made room and here, where nothing listened to it.
            refuseCanceled(program, signal);

            return await this.start(argv, options);
        } finally {
            const next = this.waiting.shift();

            if (next === undefined) {
                this.unbounded--;
            } else {
                next();
            }
        }
    }

    /* Resolves once a program that ended hands its place on; an abort takes the one that waits out of the queue. */
    private place(program: string, signal: AbortSignal | undefined): Promise<void> {
        return new Promise((resolve, reject) => {
            const take = (): void => {
                signal?.removeEventListener('abort', leave);
                resolve();
            };
            const leave = (): void => {
                this.waiting.splice(this.waiting.indexOf(take), 1);
                reject(canceled(program));
            };

            this.waiting.push(take);
            signal?.addEventListener('abort', leave, { once: true });
        });
    }

    private async start(argv: readonly string[], options: RunOptions): Promise<RunResult> {
        const { cwd, env, stdin, timeoutMs, signal, killAfterMs = KILL_AFTER_MS, stdout, stderr, onOutput } = options;
        const abandoned = Promise.withResolvers<never>();
        let run: number | null = null;
        const stop = (): void => {
            if (run !== null) {
                // A guest that does not take even this ends nothing, so its answer about the program is not waited for either.
                this.link.call('kill', { run }, RESULTS.nothing, { timeoutMs: RUN_MARGIN_MS, direct: true }).catch(abandoned.reject);
            }
        };

        abandoned.promise.catch(() => undefined);
        signal?.addEventListener('abort', stop, { once: true });
        try {
            const answer = this.link.call(
                'run',
                { argv: [...argv], cwd, env, timeoutMs, killAfterMs, stdout, stderr, stdin: stdin === undefined ? 'none' : 'fed' },
                RESULTS.run,
                {
                    timeoutMs: timeoutMs === null ? null : timeoutMs + (killAfterMs ?? 0) + RUN_MARGIN_MS,
                    direct: timeoutMs === null,
                    signal,
                    onSend: (id) => {
                        run = id;
                        this.outputs.set(id, onOutput);
                        if (stdin !== undefined) {
                            void this.feed(id, typeof stdin === 'string' ? new TextEncoder().encode(stdin) : stdin);
                        }
                    }
                }
            );

            return await Promise.race([answer, abandoned.promise]);
        } finally {
            signal?.removeEventListener('abort', stop);
            if (run !== null) {
                this.outputs.delete(run);
            }
        }
    }

    /* Each piece waits until the program took the one before, for as long as the program lives. */
    private async feed(run: number, bytes: Uint8Array): Promise<void> {
        try {
            for (let offset = 0; this.outputs.has(run); offset += GUEST_CHUNK) {
                const last = offset + GUEST_CHUNK >= bytes.length;

                await this.link.call('feed', { run, d: base64(bytes.subarray(offset, offset + GUEST_CHUNK)), last }, RESULTS.nothing, {
                    timeoutMs: null,
                    direct: true
                });
                if (last) {
                    return;
                }
            }
        } catch {
            // Only a guest that ended refuses a piece, and that fails the run itself.
        }
    }
}
