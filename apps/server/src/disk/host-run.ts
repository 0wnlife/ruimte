import { limitAwake, realTimers } from '../timers.ts';
import { ProjectFsError } from './fs-error.ts';
import { KILL_AFTER_MS, type OutputLimit, type OutputStream, type RunOptions, type RunResult } from './project-fs.ts';

const PIPES_GRACE_MS = 2_000;

function hasEnded(child: Bun.Subprocess): boolean {
    return child.exitCode !== null || child.signalCode !== null;
}

/* A pid is not given out again while a group still carries it, so after its process ended one that exists is somebody else's. */
function processExists(pid: number): boolean {
    try {
        return process.kill(pid, 0);
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/* Ends a process started `detached` and whatever it started. Windows has no process groups, so there taskkill walks the tree. */
function killGroup(child: Bun.Subprocess, signal: NodeJS.Signals): void {
    if (hasEnded(child) && (process.platform === 'win32' || processExists(child.pid))) {
        return;
    }
    if (process.platform === 'win32') {
        void Bun.spawn(['taskkill', '/PID', String(child.pid), '/T', '/F'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true }).exited;

        return;
    }

    try {
        process.kill(-child.pid, signal);
    } catch {
        child.kill(signal);
    }
}

/* `ProjectFs.run` on the machine. */
export async function runOnHost(argv: readonly string[], options: RunOptions): Promise<RunResult> {
    const [program] = argv;

    if (program === undefined) {
        throw new ProjectFsError('not-started', 'There is nothing to run.');
    }
    if (options.signal?.aborted === true) {
        throw new ProjectFsError('canceled', `${program} was canceled before it started.`);
    }

    const { timeoutMs, signal, killAfterMs = KILL_AFTER_MS } = options;
    const child = start(argv, options);
    const abandoned = Promise.withResolvers<never>();
    let failure: ProjectFsError | null = null;
    let truncated = false;
    let stopTimer = (): void => undefined;
    let stopping = false;
    let settled = false;
    const stop = (): void => {
        if (stopping) {
            return;
        }
        stopping = true;
        stopTimer();
        killGroup(child, 'SIGTERM');
        if (killAfterMs !== null) {
            stopTimer = realTimers.set(() => {
                killGroup(child, 'SIGKILL');
                // What left the group keeps the pipes open, and the call would wait on it forever.
                stopTimer = realTimers.set(
                    () => abandoned.reject(failure ?? new ProjectFsError('canceled', `${program} was canceled, and what it started still runs.`)),
                    PIPES_GRACE_MS
                );
            }, killAfterMs);
        }
    };
    const fail = (error: ProjectFsError): void => {
        failure ??= error;
        stop();
    };
    const read = async (stream: ReadableStream<Uint8Array>, name: OutputStream, limit: OutputLimit): Promise<void> => {
        let room = limit.maxBytes ?? Infinity;

        for await (const chunk of stream) {
            const kept = chunk.length <= room ? chunk : chunk.subarray(0, room);

            room -= kept.length;
            if (kept.length > 0) {
                options.onOutput(kept, name);
            }
            if (kept.length < chunk.length) {
                truncated = true;
                if (limit.past === 'stop') {
                    fail(new ProjectFsError('too-large', `${program} wrote more than ${limit.maxBytes} bytes.`));
                }
            }
        }
    };

    if (timeoutMs !== null) {
        stopTimer = limitAwake(timeoutMs, () => fail(new ProjectFsError('timeout', `${program} did not end within ${timeoutMs} ms.`)));
    }
    signal?.addEventListener('abort', stop, { once: true });
    options.onStart?.(() => {
        if (!settled) {
            killGroup(child, 'SIGTERM');
        }
    });

    try {
        const ended = Promise.all([child.exited, read(child.stdout, 'stdout', options.stdout), read(child.stderr, 'stderr', options.stderr)]);
        const [code] = await Promise.race([ended, abandoned.promise]);

        if (failure !== null) {
            throw failure;
        }

        return { code, truncated };
    } finally {
        settled = true;
        stopTimer();
        signal?.removeEventListener('abort', stop);
    }
}

function start(argv: readonly string[], { cwd, env, stdin, stdout, timeoutMs, signal }: RunOptions): Bun.Subprocess<'ignore' | Uint8Array, 'pipe', 'pipe'> {
    try {
        return Bun.spawn([...argv], {
            cwd,
            env: env === undefined ? undefined : { ...process.env, ...env },
            stdin: stdin === undefined ? 'ignore' : typeof stdin === 'string' ? new TextEncoder().encode(stdin) : stdin,
            stdout: 'pipe',
            stderr: 'pipe',
            // A group of its own for a program that may be ended, so the end takes a credential helper or a hook with it.
            // Windows would open a console window for it, and taskkill finds the tree there anyway.
            detached: (timeoutMs !== null || signal !== undefined || stdout.past === 'stop') && process.platform !== 'win32'
        });
    } catch (error) {
        throw new ProjectFsError('not-started', `${argv[0]} could not be started: ${error instanceof Error ? error.message : String(error)}`);
    }
}
