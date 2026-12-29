import { ProjectFsError } from './fs-error.ts';
import type { FsPlace } from './fs-place.ts';
import type { PathFlavor } from './paths.ts';

/*
 * The file system a project lives on, so the stores, the file requests and git reach a folder on the machine
 * (`hostFs`, `host-fs.ts`) and one inside an environment (`GuestFs`, `environments/guest-client.ts`) through the same
 * calls. Paths are absolute in the port's own flavor (`path`), never a mix: inside an environment they are POSIX on
 * every machine. Every failure is a `ProjectFsError`.
 */

export type FsKind = 'file' | 'directory' | 'symlink' | 'other';

export interface FsStat {
    kind: FsKind;
    size: number;
    /* As the system tells it, with its fraction; what a client is told of it is `mtimeOf`. */
    mtimeMs: number;
    /* The permission bits. */
    mode: number;
    /* The same for as long as the same file stands at the path, whatever is written into it. */
    identity: string;
}

export interface FsName {
    name: string;
    kind: FsKind;
}

export interface FsEntry extends FsStat, FsName {
    /* The entry's path under the folder as it was asked, never where a link led. */
    path: string;
}

export interface FsListing {
    entries: FsEntry[];
    /* Whether the list was cut or a deeper folder could not be read, so what is not in it may still be there. */
    truncated: boolean;
}

export interface ListOptions {
    /* 1 lists the folder itself; deeper levels follow folders, never links. */
    depth?: number;
    /* False leaves out names that start with a dot. */
    hidden?: boolean;
    /* At most this many entries, and never more than `MAX_LIST_ENTRIES`. */
    limit?: number;
}

export interface WriteOptions {
    /* Through a temporary file in the same folder and a rename, so a reader never sees half of it. A large file inside an environment always goes that way. */
    atomic: boolean;
    /* The permission bits; an atomic write over a file keeps that file's without them. */
    mode?: number;
}

/* How much of a stream is told. Past it the program is ended and the run fails with `too-large`, or it runs on and the rest is dropped where it is written. */
export interface OutputLimit {
    maxBytes: number | null;
    past: 'stop' | 'discard';
}

export type OutputStream = 'stdout' | 'stderr';

interface ProgramOptions {
    cwd: string;
    env?: Record<string, string>;
    stdin?: Uint8Array | string;
    /* Ends the program after this long, and fails the call with `timeout`. Null never does, for a program that writes. */
    timeoutMs: number | null;
    /*
     * Ends the program. The call then settles with how the program really ended, which may be a success it had reached
     * already; aborted before the start it fails with `canceled`.
     */
    signal?: AbortSignal;
    /*
     * An end is SIGTERM to the program and what it started, and SIGKILL to what is left this much later, after which the
     * call settles whatever holds its pipes. `KILL_AFTER_MS` without it; null never sends SIGKILL.
     */
    killAfterMs?: number | null;
}

export interface RunOptions extends ProgramOptions {
    stdout: OutputLimit;
    stderr: OutputLimit;
    onOutput(chunk: Uint8Array, stream: OutputStream): void;
    /*
     * Told once the program runs how to send it and what it started one more SIGTERM, since an abort comes only once and
     * may miss a program that was just starting. Nothing happens once the call settled. Only the machine tells it: inside
     * an environment an abort ends in a SIGKILL.
     */
    onStart?(terminate: () => void): void;
}

export interface RunResult {
    code: number;
    /* Whether a stream lost what came past its limit. */
    truncated: boolean;
}

export interface SpawnOptions extends ProgramOptions {
    /* Past this many bytes of stdout the run fails with `too-large`; `SPAWN_MAX_BYTES` without it. */
    maxBytes?: number | null;
}

export interface SpawnResult {
    code: number;
    stdout: Uint8Array;
    /* Its first `STDERR_MAX_BYTES`. */
    stderr: string;
}

/* A path that came to be, holds something else now, or is gone. A save through a rename reads as `created`. */
export interface FsChange {
    path: string;
    kind: 'created' | 'changed' | 'removed';
}

/* What one window of changes held. Past `MAX_WATCH_PATHS` it is `overflow`: anything below the root may have changed. */
export type FsBurst = { kind: 'paths'; changes: FsChange[] } | { kind: 'overflow' };

export interface WatchListener {
    onChange(burst: FsBurst): void;
    /* The watch is over without its owner stopping it: it could not start, broke, lost its root or its environment. Told once, after `watch` returned. */
    onEnd(error: ProjectFsError): void;
}

/* Stops a watch, which tells nothing from then on; calling it twice is fine. */
export type Unwatch = () => void;

/* A folder of this machine shown inside another: where, by its names from that one joined with `/`, and its path on the machine. */
export interface ShownFolder {
    at: string;
    folder: string;
}

export interface ProjectFs {
    readonly place: FsPlace;
    readonly path: PathFlavor;
    /*
     * A path of this port as a program that `run` starts knows it, for one that goes in an argument or a variable, and a
     * path such a program printed as this port has it. The same path, except where the port names a folder of the machine
     * that its programs have elsewhere (`MountedFs`). `run` maps its own `cwd`.
     */
    toProgram(path: string): string;
    fromProgram(path: string): string;
    /*
     * The folders of this machine that an environment shows in a folder that exists only inside it, however deep: what acts on
     * everything in that folder acts on them as well. None for any other port.
     */
    machineFoldersIn(folder: string): readonly ShownFolder[];
    stat(path: string): Promise<FsStat>;
    lstat(path: string): Promise<FsStat>;
    realpath(path: string): Promise<string>;
    /* At most `READ_CHUNK` bytes of a regular file from `offset`; fewer only at its end. */
    read(path: string, options?: { offset?: number; length?: number }): Promise<Uint8Array>;
    /*
     * Every name in a folder with what it is, however many, at the cost of one directory read. A name inside an environment
     * that is none on this machine is left out, or fails the call with `whole`, for a caller that copies or removes by it.
     */
    names(dir: string, options?: { whole?: boolean }): Promise<FsName[]>;
    list(dir: string, options?: ListOptions): Promise<FsListing>;
    /* A link at the end of the path is followed, and stays a link; one that leads nowhere fails with `not-found`. */
    write(path: string, bytes: Uint8Array, options: WriteOptions): Promise<void>;
    mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<void>;
    /* A regular file with its permission bits. `exclusive` refuses a taken name, and leaves nothing behind when it fails halfway. */
    copy(from: string, to: string, options: { exclusive: boolean }): Promise<void>;
    rename(from: string, to: string, options?: { noReplace?: boolean }): Promise<void>;
    /* A file, a link or an empty folder. */
    delete(path: string): Promise<void>;
    deleteTree(path: string): Promise<void>;
    /* A new folder for temporary files that only this user reads. The caller removes it (`withScratch`). */
    scratch(): Promise<string>;
    watch(root: string, options: { recursive: boolean }, listener: WatchListener): Unwatch;
    /* Runs a program and tells its output as it comes. */
    run(argv: readonly string[], options: RunOptions): Promise<RunResult>;
    /* `run` for a program whose output is wanted whole. */
    spawn(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult>;
}

/* A project's file system, or why there is none right now. Not ready is never the machine and never an empty folder. */
export type FsLookup = { kind: 'ready'; fs: ProjectFs } | { kind: 'not-ready'; reason: string };

export function readyFs(lookup: FsLookup): ProjectFs {
    if (lookup.kind === 'not-ready') {
        throw new ProjectFsError('not-ready', lookup.reason);
    }

    return lookup.fs;
}

export const READ_CHUNK = 1024 * 1024;
export const MAX_LIST_ENTRIES = 10_000;
export const MAX_WATCH_PATHS = 1000;
export const SPAWN_MAX_BYTES = 2 * 1024 * 1024;
export const STDERR_MAX_BYTES = 1024 * 1024;
// Enough for git to remove its lock files, and little enough that a person who canceled still waits on it.
export const KILL_AFTER_MS = 5_000;
// Long enough to take a save that writes several files as one burst.
export const WATCH_COALESCE_MS = 100;
// A timer cannot wait longer, and one asked to fires at once.
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/* A file piece by piece, so its size never has to fit in memory. */
export async function* readChunks(fs: ProjectFs, path: string): AsyncGenerator<Uint8Array> {
    for (let offset = 0; ;) {
        const chunk = await fs.read(path, { offset, length: READ_CHUNK });

        offset += chunk.length;
        yield chunk;
        if (chunk.length < READ_CHUNK) {
            return;
        }
    }
}

/* The whole file, refused past `maxBytes` so a log that grows never fills the machine's memory. */
export async function readAll(fs: ProjectFs, path: string, maxBytes: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let total = 0;

    for await (const chunk of readChunks(fs, path)) {
        total += chunk.length;
        if (total > maxBytes) {
            throw new ProjectFsError('too-large', `${path} is larger than ${maxBytes} bytes`);
        }
        chunks.push(chunk);
    }

    return Buffer.concat(chunks);
}

/* Runs `work` with a scratch folder that is gone afterwards. */
export async function withScratch<T>(fs: ProjectFs, work: (folder: string) => Promise<T>): Promise<T> {
    const folder = await fs.scratch();

    try {
        return await work(folder);
    } finally {
        try {
            await fs.deleteTree(folder);
        } catch (error) {
            // The answer of the work, or its own failure, is worth more than a leftover among temporary files.
            console.warn(`Removing the temporary folder ${folder} failed:`, error instanceof Error ? error.message : error);
        }
    }
}

/* `spawn` on top of a port's `run`. */
export async function collectRun(run: ProjectFs['run'], argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
    const { maxBytes = SPAWN_MAX_BYTES, ...program } = options;
    const chunks: Record<OutputStream, Uint8Array[]> = { stdout: [], stderr: [] };
    const { code } = await run(argv, {
        ...program,
        stdout: { maxBytes, past: 'stop' },
        stderr: { maxBytes: STDERR_MAX_BYTES, past: 'discard' },
        onOutput: (chunk, stream) => chunks[stream].push(chunk)
    });

    return { code, stdout: Buffer.concat(chunks.stdout), stderr: Buffer.concat(chunks.stderr).toString('utf8') };
}
