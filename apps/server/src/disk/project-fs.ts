import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { SYSTEM_WATCH, type WatchSeams } from '@adecore/agents';

/*
 * The file system a project lives on, so the stores, the file requests and git reach a folder on the machine
 * (`hostFs`) and one inside an environment (`GuestFs`, `environments/guest-client.ts`) through the same calls. Paths are
 * absolute in the port's own flavor (`path`), never a mix: inside an environment they are POSIX on every machine.
 */

export type FsErrorCode = 'not-found' | 'outside-root' | 'exists' | 'not-a-directory' | 'timeout' | 'failed' | 'ended';

export class ProjectFsError extends Error {
    readonly code: FsErrorCode;

    constructor(code: FsErrorCode, message: string) {
        super(message);
        this.code = code;
        this.name = 'ProjectFsError';
    }
}

export type FsKind = 'file' | 'directory' | 'symlink' | 'other';

export interface FsStat {
    kind: FsKind;
    size: number;
    mtimeMs: number;
    /* The permission bits. */
    mode: number;
}

export interface FsEntry extends FsStat {
    /* The entry's path under the folder as it was asked, never where a link led. */
    path: string;
    name: string;
}

export interface ListOptions {
    /* 1 lists the folder itself; deeper levels follow folders, never links. */
    depth?: number;
    /* False leaves out names that start with a dot. */
    hidden?: boolean;
    /* At most this many entries (and never more than `MAX_LIST_ENTRIES`); a caller that got exactly that many asks deeper parts by itself. */
    limit?: number;
}

export interface WriteOptions {
    /* Through a temporary file in the same folder and a rename, so a reader never sees half of it. */
    atomic: boolean;
    /* The permission bits; an atomic write over a file keeps that file's without them. */
    mode?: number;
}

export interface SpawnOptions {
    cwd: string;
    env?: Record<string, string>;
    stdin?: Uint8Array | string;
    timeoutMs?: number;
    /* Past this many bytes of stdout the program is stopped and the run fails. */
    maxBytes?: number;
}

export interface SpawnResult {
    code: number;
    stdout: Uint8Array;
    stderr: string;
}

export interface RunOptions {
    cwd: string;
    env?: Record<string, string>;
    /* What it printed, stdout and stderr together, as it comes. */
    onOutput(chunk: Uint8Array): void;
}

/* Stops a watch; calling it twice is fine. */
export type Unwatch = () => void;

export interface ProjectFs {
    /* `machine`, or `<environment>/<instance>` for one inside. */
    readonly key: string;
    readonly path: typeof posix | typeof win32;
    stat(path: string): Promise<FsStat>;
    lstat(path: string): Promise<FsStat>;
    realpath(path: string): Promise<string>;
    /* At most `READ_CHUNK` bytes from `offset`; fewer only at the end of the file. */
    read(path: string, options?: { offset?: number; length?: number }): Promise<Uint8Array>;
    list(dir: string, options?: ListOptions): Promise<FsEntry[]>;
    write(path: string, bytes: Uint8Array, options: WriteOptions): Promise<void>;
    mkdir(path: string, options: { recursive: boolean }): Promise<void>;
    rename(from: string, to: string, options?: { noReplace?: boolean }): Promise<void>;
    /* A file, a link or an empty folder. */
    delete(path: string): Promise<void>;
    deleteTree(path: string): Promise<void>;
    /* `onChange` gets the paths of one burst at once, at most `MAX_WATCH_PATHS`. */
    watch(root: string, options: { recursive: boolean }, onChange: (paths: string[]) => void): Unwatch;
    /* A short internal call: ended past `timeoutMs`, refused past `maxBytes` of stdout. */
    spawn(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult>;
    /*
     * A person's own command, such as a routine's: never stopped on a clock and never cut, its output streamed to
     * `onOutput`, so whoever keeps it decides how much. Settles with its exit code once it ends.
     */
    run(argv: readonly string[], options: RunOptions): Promise<number>;
}

export const READ_CHUNK = 1024 * 1024;
export const MAX_LIST_ENTRIES = 10_000;
export const MAX_WATCH_PATHS = 1000;
export const SPAWN_TIMEOUT_MS = 30_000;
export const SPAWN_MAX_BYTES = 2 * 1024 * 1024;
const STDERR_MAX = 64 * 1024;
// Long enough to take a save that writes several files as one burst.
export const WATCH_COALESCE_MS = 100;

/* The whole file, read chunk by chunk, refused past `maxBytes` so a log that grows never fills the machine's memory. */
export async function readAll(fs: ProjectFs, path: string, maxBytes: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let total = 0;

    while (true) {
        const chunk = await fs.read(path, { offset: total, length: READ_CHUNK });

        total += chunk.length;
        if (total > maxBytes) {
            throw new ProjectFsError('failed', `${path} is larger than ${maxBytes} bytes`);
        }
        chunks.push(chunk);
        if (chunk.length < READ_CHUNK) {
            break;
        }
    }

    return Buffer.concat(chunks);
}

/* What a Node error code means to a caller of the port. */
export function fsErrorOf(error: unknown): ProjectFsError {
    if (error instanceof ProjectFsError) {
        return error;
    }

    const code = (error as NodeJS.ErrnoException | null)?.code;
    const message = error instanceof Error ? error.message : String(error);

    switch (code) {
        case 'ENOENT':
            return new ProjectFsError('not-found', message);
        case 'EEXIST':
        case 'ENOTEMPTY':
            return new ProjectFsError('exists', message);
        case 'ENOTDIR':
            return new ProjectFsError('not-a-directory', message);
        default:
            return new ProjectFsError('failed', message);
    }
}

function kindOf(stats: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FsKind {
    if (stats.isFile()) {
        return 'file';
    }
    if (stats.isDirectory()) {
        return 'directory';
    }

    return stats.isSymbolicLink() ? 'symlink' : 'other';
}

function statOf(stats: Awaited<ReturnType<typeof lstat>>): FsStat {
    return { kind: kindOf(stats), size: Number(stats.size), mtimeMs: Math.floor(Number(stats.mtimeMs)), mode: Number(stats.mode) & 0o7777 };
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (error) {
        throw fsErrorOf(error);
    }
}

export interface HostFsSeams {
    watch: WatchSeams;
    platform: NodeJS.Platform;
}

/*
 * The machine's own disk. It has no jail of its own: the callers on the machine keep their own rules
 * (`disk/machine-home.ts`), as they did before the port.
 */
export function createHostFs(seams: HostFsSeams): ProjectFs {
    const paths = seams.platform === 'win32' ? win32 : posix;

    const list = async (dir: string, options: ListOptions = {}): Promise<FsEntry[]> => {
        const depth = Math.max(1, Math.min(options.depth ?? 1, 64));
        const limit = Math.max(1, Math.min(options.limit ?? MAX_LIST_ENTRIES, MAX_LIST_ENTRIES));
        const entries: FsEntry[] = [];

        if (!(await stat(dir)).isDirectory()) {
            throw new ProjectFsError('not-a-directory', `${dir} is not a folder`);
        }

        const walk = async (folder: string, level: number): Promise<void> => {
            let names;

            try {
                names = await readdir(folder, { withFileTypes: true });
            } catch (error) {
                // Only the folder asked for fails the list; one below it that went away is just not there.
                if (level === 1) {
                    throw error;
                }

                return;
            }
            for (const dirent of names) {
                if (entries.length >= limit) {
                    return;
                }
                if (options.hidden === false && dirent.name.startsWith('.')) {
                    continue;
                }

                const full = paths.join(folder, dirent.name);
                const stats = await lstat(full).catch(() => null);

                if (stats === null) {
                    continue;
                }
                entries.push({ path: full, name: dirent.name, ...statOf(stats) });
                if (stats.isDirectory() && level < depth) {
                    await walk(full, level + 1);
                }
            }
        };

        await walk(paths.resolve(dir), 1);

        return entries;
    };

    const write = async (path: string, bytes: Uint8Array, options: WriteOptions): Promise<void> => {
        if (!options.atomic) {
            await writeFile(path, bytes, options.mode === undefined ? undefined : { mode: options.mode });
            if (options.mode !== undefined) {
                await chmod(path, options.mode);
            }

            return;
        }

        const mode =
            options.mode ??
            (await stat(path).then(
                (stats) => stats.mode & 0o7777,
                () => undefined
            ));
        const temp = paths.join(paths.dirname(path), `.${paths.basename(path)}.ruimte-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`);

        try {
            await writeFile(temp, bytes, { flag: 'wx', mode: mode ?? 0o666 });
            if (mode !== undefined) {
                await chmod(temp, mode);
            }
            await rename(temp, path);
        } catch (error) {
            try {
                await unlink(temp);
            } catch {
                // The write's own failure is the one to report; a temporary file that never came is no news.
            }
            throw error;
        }
    };

    const renameTo = async (from: string, to: string, options: { noReplace?: boolean } = {}): Promise<void> => {
        if (!options.noReplace) {
            await rename(from, to);

            return;
        }
        // A hard link refuses a taken name in the same call that makes it; a folder has none, so it is looked for first.
        if ((await lstat(from)).isDirectory()) {
            if ((await lstat(to).catch(() => null)) !== null) {
                throw new ProjectFsError('exists', `${to} is already there`);
            }
            await rename(from, to);

            return;
        }
        await link(from, to);
        await unlink(from);
    };

    const watch = (root: string, options: { recursive: boolean }, onChange: (paths: string[]) => void): Unwatch => {
        const pending = new Set<string>();
        let cancel: (() => void) | null = null;
        let closed = false;
        const tell = (changed: string): void => {
            pending.add(changed);
            if (cancel !== null || closed) {
                return;
            }
            // A window from the first change, not a quiet period, so a tree that keeps changing still reports.
            cancel = seams.watch.schedule(() => {
                cancel = null;

                const burst = [...pending].slice(0, MAX_WATCH_PATHS);

                pending.clear();
                onChange(burst);
            }, WATCH_COALESCE_MS);
        };
        const handle = seams.watch.watch(root, options, (_event, filename) => tell(filename === null ? root : paths.join(root, filename)));

        // A watcher that fails says the whole tree may have changed, once, and stays closed.
        handle.on('error', () => tell(root));

        return () => {
            if (closed) {
                return;
            }
            closed = true;
            cancel?.();
            handle.close();
        };
    };

    return {
        key: 'machine',
        path: paths,
        stat: (path) => guarded(async () => statOf(await stat(path))),
        lstat: (path) => guarded(async () => statOf(await lstat(path))),
        realpath: (path) => guarded(() => realpath(path)),
        read: (path, options = {}) =>
            guarded(async () => {
                const length = Math.max(0, Math.min(options.length ?? READ_CHUNK, READ_CHUNK));
                const handle = await open(path, constants.O_RDONLY);

                try {
                    const buffer = Buffer.alloc(length);
                    const { bytesRead } = await handle.read(buffer, 0, length, Math.max(0, options.offset ?? 0));

                    return buffer.subarray(0, bytesRead);
                } finally {
                    await handle.close();
                }
            }),
        list: (dir, options) => guarded(() => list(dir, options)),
        write: (path, bytes, options) => guarded(() => write(path, bytes, options)),
        mkdir: (path, options) => guarded(async () => void (await mkdir(path, options))),
        rename: (from, to, options) => guarded(() => renameTo(from, to, options)),
        delete: (path) => guarded(async () => ((await lstat(path)).isDirectory() ? rmdir(path) : unlink(path))),
        deleteTree: (path) => guarded(() => rm(path, { recursive: true })),
        watch,
        spawn: (argv, options) => guarded(() => spawnOnHost(argv, options)),
        run: (argv, options) => guarded(() => runOnHost(argv, options))
    };
}

async function runOnHost(argv: readonly string[], options: RunOptions): Promise<number> {
    if (argv.length === 0) {
        throw new ProjectFsError('failed', 'nothing to run');
    }

    const child = Bun.spawn([...argv], { cwd: options.cwd, env: { ...process.env, ...options.env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const pass = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
        for await (const chunk of stream) {
            options.onOutput(chunk);
        }
    };
    const [code] = await Promise.all([child.exited, pass(child.stdout), pass(child.stderr)]);

    return code;
}

async function spawnOnHost(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
    if (argv.length === 0) {
        throw new ProjectFsError('failed', 'nothing to run');
    }

    const timeoutMs = options.timeoutMs ?? SPAWN_TIMEOUT_MS;
    const maxBytes = Math.min(options.maxBytes ?? SPAWN_MAX_BYTES, SPAWN_MAX_BYTES);
    // A group of its own on POSIX, so a stop reaches what it started too, which would otherwise hold its pipes open.
    const group = process.platform !== 'win32';
    const child = Bun.spawn([...argv], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdin: options.stdin === undefined ? 'ignore' : typeof options.stdin === 'string' ? Buffer.from(options.stdin) : options.stdin,
        stdout: 'pipe',
        stderr: 'pipe',
        detached: group
    });
    const stop = (): void => {
        try {
            if (group) {
                process.kill(-child.pid, 'SIGKILL');
            } else {
                child.kill('SIGKILL');
            }
        } catch {
            child.kill('SIGKILL');
        }
    };
    let over: ProjectFsError | null = null;
    const timer = setTimeout(() => {
        over = new ProjectFsError('timeout', `${argv[0]} did not end within ${timeoutMs} ms`);
        stop();
    }, timeoutMs);
    const readOut = async (): Promise<Uint8Array> => {
        const chunks: Uint8Array[] = [];
        let total = 0;

        for await (const chunk of child.stdout) {
            total += chunk.length;
            if (total > maxBytes) {
                over ??= new ProjectFsError('failed', `${argv[0]} wrote more than ${maxBytes} bytes`);
                stop();
                break;
            }
            chunks.push(chunk);
        }

        return Buffer.concat(chunks);
    };

    try {
        const [stdout, stderr, code] = await Promise.all([readOut(), new Response(child.stderr).text(), child.exited]);

        if (over !== null) {
            throw over;
        }

        return { code, stdout, stderr: stderr.slice(0, STDERR_MAX) };
    } finally {
        clearTimeout(timer);
    }
}

export const hostFs: ProjectFs = createHostFs({ watch: SYSTEM_WATCH, platform: process.platform });
