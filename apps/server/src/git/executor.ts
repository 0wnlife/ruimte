import { AsyncLocalStorage } from 'node:async_hooks';
import { orAbsent, ProjectFsError } from '../disk/fs-error.ts';
import { cacheKey } from '../disk/fs-place.ts';
import { hostFs } from '../disk/host-fs.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { gitFolderOf, RunsInsideError } from '../disk/machine-start.ts';
import { isBelow, isInside, type PathFlavor } from '../disk/paths.ts';
import type { OutputStream, ProjectFs } from '../disk/project-fs.ts';
import { GIT, isTrustedGitFolder, refusedAsBare } from './bare-repository.ts';
import { nativePath } from './native-path.ts';

/*
 * Where git runs: on the machine or inside an environment, through the `ProjectFs` its repositories live on. Every git
 * call under `git/` and every file of a repository it reads goes through the executor in effect (`onGit`), and its
 * paths are in the flavor of `fs.path`.
 */

export interface GitResult<Output = string> {
    code: number;
    stdout: Output;
    stderr: string;
    /* Only set by a call that was given `timeoutMs`: git was ended for taking longer. */
    timedOut?: boolean;
}

export interface GitOptions {
    env?: Record<string, string>;
    stdin?: string;
    /* Ends git after this long, for a question about a folder that may sit on a slow or stuck volume. */
    timeoutMs?: number;
}

export interface StreamOptions {
    env?: Record<string, string>;
    /* Every line git wrote, stdout and stderr both, trimmed and never empty. */
    onLine?(line: string): void;
    /* Told before the command starts how to end it with everything it started: a hook git started keeps the output
       pipes open after git itself is gone, and the call would never come back. */
    onSpawn?(kill: () => void): void;
    /* What the command reads on stdin; without it stdin is closed. */
    stdin?: string;
    /* Keeps only the last this many characters of stdout while it streams, so a huge answer never sits whole in memory. */
    keepTail?: number;
}

export interface GitExecutor {
    readonly fs: ProjectFs;
    run(args: readonly string[], cwd: string, options?: GitOptions): Promise<GitResult<Uint8Array>>;
    /* A command whose lines are told while it runs. */
    stream(command: string, args: readonly string[], cwd: string, options?: StreamOptions): Promise<GitResult>;
}

// What a shell calls a process that SIGTERM or SIGKILL ended.
const CANCELED_CODE = 143;
const KILLED_CODE = 137;

// Far past what git prints about the largest checkout. An environment decides what its git prints, and the daemon holds it whole.
const INSIDE_MAX_OUTPUT = 256 * 1024 * 1024;

/*
 * A folder of the machine shown inside belongs to the user of the machine, who often is another one than the user inside, and
 * git refuses a repository of another user. The project was bound to the environment for its work to run there, so there it is
 * trusted. Set for the run alone, never in a configuration file.
 */
const OWNED_BY_ANOTHER: Record<string, string> = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' };

/*
 * A run git had no part in. A program that cannot start reads as code 128, the same code git itself uses for "this is
 * not a repository". Any other failure of the port says nothing about the repository, so it is thrown with its reason.
 */
function withoutGit(error: unknown, program: string, timeoutMs: number | undefined): GitResult<Uint8Array> {
    if (error instanceof ProjectFsError && error.code === 'not-started') {
        return { code: 128, stdout: new Uint8Array(), stderr: notStarted(program) };
    }
    if (error instanceof ProjectFsError && error.code === 'timeout' && timeoutMs !== undefined) {
        return { code: KILLED_CODE, stdout: new Uint8Array(), stderr: '', timedOut: true };
    }

    throw error;
}

/*
 * Git writes its progress to stderr, one carriage return at a time, so this splits on both line endings and hands every
 * line on while the command runs. Everything it wrote is kept as well: a failure is only readable with its whole
 * output, not with the last line of it.
 */
class LineReader {
    private readonly decoder = new TextDecoder();
    private readonly onLine: (line: string) => void;
    private readonly keepTail: number | undefined;
    private pending = '';
    private whole = '';

    constructor(onLine: (line: string) => void, keepTail?: number) {
        this.onLine = onLine;
        this.keepTail = keepTail;
    }

    take(chunk: Uint8Array): void {
        const text = this.decoder.decode(chunk, { stream: true });

        this.whole += text;
        if (this.keepTail !== undefined && this.whole.length > this.keepTail) {
            this.whole = this.whole.slice(-this.keepTail);
        }

        const lines = (this.pending + text).split(/\r\n|\r|\n/);

        this.pending = lines.pop() ?? '';
        lines.forEach((line) => this.emit(line));
    }

    end(): string {
        this.emit(this.pending);

        return this.whole;
    }

    private emit(line: string): void {
        const trimmed = line.trim();

        if (trimmed !== '') {
            this.onLine(trimmed);
        }
    }
}

/* What a run says whose program is not there. */
export function notStarted(program: string): string {
    return `${program} could not be started`;
}

/*
 * Throws when git found no repository inside while the folder is in one: its git folder is not shown there, as for a
 * worktree of a repository elsewhere, or the environment has no git. Either would read as a folder in no repository, which
 * the person knows is not so.
 */
async function refuseUnfound(fs: ProjectFs, cwd: string, stderr: string): Promise<void> {
    const gitFolder = fs.place.kind === 'mounted' ? await gitFolderOf(cwd) : null;

    if (gitFolder === null) {
        return;
    }

    try {
        fs.toProgram(gitFolder);
    } catch (error) {
        if (error instanceof ProjectFsError && error.code === 'outside-root') {
            throw new RunsInsideError('runs-inside', `Git runs inside the environment of this project, and its repository is not there: ${error.message}.`);
        }

        throw error;
    }

    if (stderr === notStarted('git')) {
        throw new RunsInsideError('runs-inside', 'Git runs inside the environment of this project, and could not be started there. Install git in it first.');
    }
}

/* Git through a `ProjectFs`. No run has a deadline but one the caller gave, since a git that writes is never ended on a clock. */
export function gitExecutorOn(fs: ProjectFs): GitExecutor {
    const always = fs.place.kind === 'mounted' ? OWNED_BY_ANOTHER : {};
    const maxBytes = fs.place.kind === 'machine' ? null : INSIDE_MAX_OUTPUT;
    const spawn = async (command: readonly string[], cwd: string, { env, stdin, timeoutMs }: GitOptions): Promise<GitResult<Uint8Array>> => {
        try {
            return await fs.spawn(command, { cwd, env: { ...always, ...env }, stdin, timeoutMs: timeoutMs ?? null, maxBytes });
        } catch (error) {
            return withoutGit(error, 'git', timeoutMs);
        }
    };
    /*
     * Git for a command that may run hooks. They inherit what `-c` sets, and one that works in a bare repository would
     * fail over it. Asked at every run, since the command before it may have changed what stands in the folder.
     */
    const gitWithHooks = async (cwd: string): Promise<readonly string[]> => {
        const { code } = await spawn([...GIT, 'rev-parse', '--git-dir'], cwd, {});

        return code === 0 ? ['git'] : GIT;
    };

    return {
        fs,
        async run(args, cwd, options = {}) {
            const result = await spawn([...GIT, ...args], cwd, options);

            // The main path of a worktree list is the repository itself when that is bare, and the daemon works from there.
            if (refusedAsBare(result.code, result.stderr) && (await isTrustedGitFolder(fs, cwd))) {
                return await spawn(['git', ...args], cwd, options);
            }
            // What git says when it finds no repository, among other things.
            if (result.code === 128) {
                await refuseUnfound(fs, cwd, result.stderr);
            }

            return result;
        },
        async stream(command, args, cwd, options = {}) {
            const onLine = options.onLine ?? ((): void => undefined);
            const readers: Record<OutputStream, LineReader> = { stdout: new LineReader(onLine, options.keepTail), stderr: new LineReader(onLine) };
            const canceled = new AbortController();
            const limit = { maxBytes, past: 'stop' as const };

            let terminate = (): void => undefined;

            // Every press of Cancel is one SIGTERM, since the first may miss a program a hook was just starting.
            options.onSpawn?.(() => {
                if (canceled.signal.aborted) {
                    terminate();
                } else {
                    canceled.abort();
                }
            });

            const started = command === 'git' ? await gitWithHooks(cwd) : [command];

            try {
                const { code } = await fs.run([...started, ...args], {
                    cwd,
                    env: { ...always, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...options.env },
                    stdin: options.stdin,
                    timeoutMs: null,
                    signal: canceled.signal,
                    onStart: (again) => {
                        terminate = again;
                    },
                    // On the machine an end stays one SIGTERM, since a hook may still be putting changes back.
                    killAfterMs: fs.place.kind === 'machine' ? null : undefined,
                    stdout: limit,
                    stderr: limit,
                    onOutput: (chunk, stream) => readers[stream].take(chunk)
                });

                return { code, stdout: readers.stdout.end(), stderr: readers.stderr.end() };
            } catch (error) {
                if (error instanceof ProjectFsError && error.code === 'canceled') {
                    return { code: CANCELED_CODE, stdout: readers.stdout.end(), stderr: readers.stderr.end() };
                }

                return { ...withoutGit(error, command, undefined), stdout: '' };
            }
        }
    };
}

/* Git that cannot run now, for work on files at `fs` that may need no git at all: each run throws why. */
export function refusedGit(fs: ProjectFs, reason: unknown): GitExecutor {
    return {
        fs,
        run: () => Promise.reject(reason),
        stream: () => Promise.reject(reason)
    };
}

/* Git on the machine. */
export const MACHINE_GIT: GitExecutor = gitExecutorOn(hostFs);

const executors = new AsyncLocalStorage<GitExecutor>();

/* Runs `work` with every git call and repository file read in it going through `executor`, also what it starts later on. */
export function onGit<T>(executor: GitExecutor, work: () => T): T {
    return executors.run(executor, work);
}

/* `onGit` for work whose paths are the machine's own, whatever place the caller is in. */
export function onMachine<T>(work: () => T): T {
    return onGit(MACHINE_GIT, work);
}

/* The executor in effect. The same path can be a repository in two places, so work that never said where it runs is refused rather than run on the machine. */
export function currentGit(): GitExecutor {
    const executor = executors.getStore();

    if (executor === undefined) {
        throw new Error('Git was asked without saying where it runs: wrap the caller in onGit or onMachine.');
    }

    return executor;
}

/* The path flavor of the executor in effect. */
export function gitPaths(): PathFlavor {
    return currentGit().fs.path;
}

/* `isInside` in the flavor of the executor in effect. */
export function gitWithin(folder: string, path: string): boolean {
    return isInside(gitPaths(), folder, path);
}

/* `isBelow` in the flavor of the executor in effect. */
export function gitBelow(folder: string, path: string): boolean {
    return isBelow(gitPaths(), folder, path);
}

/* Where a path leads with every link followed, on the file system git runs on; null when it is not there. */
export function realOfGit(path: string): Promise<string | null> {
    return orAbsent(currentGit().fs.realpath(path));
}

/* A path in the separators of the executor's flavor, whoever wrote it. */
export function gitFlavored(path: string): string {
    return nativePath(path, gitPaths().sep === '\\' ? 'win32' : 'linux');
}

/* A path git printed or keeps in a file, as the executor has it: on Windows git writes `C:/x/y`, and inside an environment the path there. */
export function gitNative(path: string): string {
    return gitFlavored(currentGit().fs.fromProgram(path));
}

/* A path for an argument or a variable of git; a relative one stays as it is. */
export function gitPath(path: string): string {
    const { fs } = currentGit();

    return fs.path.isAbsolute(path) ? fs.toProgram(path) : path;
}

/* Whether git finds a folder where it runs, which it does not for one the environment does not show. */
export function gitReaches(folder: string): boolean {
    try {
        currentGit().fs.toProgram(folder);

        return true;
    } catch (error) {
        if (error instanceof ProjectFsError && error.code === 'outside-root') {
            return false;
        }

        throw error;
    }
}

/* What a cache of something about a path keys on, in the place git runs in. */
export function gitCacheKey(path: string): string {
    return cacheKey(currentGit().fs.place, path);
}

/* Whether a path git works on can be read on the machine as well, beside the file system git runs on. */
export function gitSharesDisk(path: string): boolean {
    return readInsideOnly(path) === null;
}

/* Whether git runs on the machine itself, so what it is given and leaves behind may lie anywhere here. */
export function gitOnMachine(): boolean {
    return currentGit().fs.place.kind === 'machine';
}
