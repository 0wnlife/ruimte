import { constants } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { posix, win32 } from 'node:path';
import { SYSTEM_WATCH, type WatchSeams } from '@adecore/agents';
import { fsErrorOf, isAbsent, isHidden, orAbsent, ProjectFsError } from './fs-error.ts';
import { MACHINE_PLACE } from './fs-place.ts';
import { runOnHost } from './host-run.ts';
import { watchHost } from './host-watch.ts';
import { refuseStartInside } from './machine-start.ts';
import type { PathFlavor } from './paths.ts';
import {
    collectRun,
    MAX_LIST_ENTRIES,
    READ_CHUNK,
    type FsEntry,
    type FsKind,
    type FsListing,
    type FsStat,
    type ListOptions,
    type ProjectFs,
    type WriteOptions
} from './project-fs.ts';

export interface HostFsSeams {
    watch: WatchSeams;
    platform: NodeJS.Platform;
}

type Stats = Awaited<ReturnType<typeof lstat>>;

export function kindOfStats(stats: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FsKind {
    if (stats.isFile()) {
        return 'file';
    }
    if (stats.isDirectory()) {
        return 'directory';
    }

    return stats.isSymbolicLink() ? 'symlink' : 'other';
}

function statOf(stats: Stats): FsStat {
    return {
        kind: kindOfStats(stats),
        size: Number(stats.size),
        mtimeMs: Math.floor(Number(stats.mtimeMs)),
        mode: Number(stats.mode) & 0o7777,
        identity: `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`
    };
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        throw fsErrorOf(error);
    }
}

/* Opening a pipe waits for its other end, and with it a thread of the pool. Windows has no such flag. */
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

async function readPart(path: string, options: { offset?: number; length?: number }): Promise<Uint8Array> {
    const length = Math.max(0, Math.min(options.length ?? READ_CHUNK, READ_CHUNK));
    const handle = await open(path, READ_FLAGS);

    try {
        if (!(await handle.stat()).isFile()) {
            throw new ProjectFsError('failed', `${path} is not a file`);
        }

        const buffer = Buffer.alloc(length);
        let filled = 0;

        // A read may answer less than it was asked, and a short answer of the port means the end of the file.
        while (filled < length) {
            const { bytesRead } = await handle.read(buffer, filled, length - filled, Math.max(0, options.offset ?? 0) + filled);

            if (bytesRead === 0) {
                break;
            }
            filled += bytesRead;
        }

        return buffer.subarray(0, filled);
    } finally {
        await handle.close();
    }
}

async function listFolder(paths: PathFlavor, dir: string, options: ListOptions): Promise<FsListing> {
    const depth = Math.max(1, options.depth ?? 1);
    const limit = Math.max(1, Math.min(options.limit ?? MAX_LIST_ENTRIES, MAX_LIST_ENTRIES));
    const entries: FsEntry[] = [];
    let truncated = false;

    const walk = async (folder: string, level: number): Promise<void> => {
        let names: string[];

        try {
            names = await guarded(() => readdir(folder));
        } catch (error) {
            // Only the folder asked for fails the list.
            if (level === 1 || !(isAbsent(error) || isHidden(error))) {
                throw error;
            }
            truncated ||= isHidden(error);

            return;
        }

        for (const name of names) {
            if (options.hidden === false && name.startsWith('.')) {
                continue;
            }
            if (entries.length >= limit) {
                truncated = true;

                return;
            }

            const path = paths.join(folder, name);
            const stats = await orAbsent(guarded(() => lstat(path)));

            if (stats === null) {
                continue;
            }
            entries.push({ path, name, ...statOf(stats) });
            if (stats.isDirectory() && level < depth) {
                await walk(path, level + 1);
            }
        }
    };

    await walk(paths.resolve(dir), 1);

    return { entries, truncated };
}

/* The file a write to this path changes: what a link at its end leads to, and the path itself for a new file. */
async function targetOf(path: string): Promise<string> {
    return (await orAbsent(guarded(() => lstat(path)))) === null ? path : await realpath(path);
}

async function writeWhole(paths: PathFlavor, path: string, bytes: Uint8Array, options: WriteOptions): Promise<void> {
    const target = await targetOf(path);

    if (!options.atomic) {
        await writeFile(target, bytes, options.mode === undefined ? undefined : { mode: options.mode });
        if (options.mode !== undefined) {
            await chmod(target, options.mode);
        }

        return;
    }

    const mode = options.mode ?? (await orAbsent(guarded(async () => (await stat(target)).mode & 0o7777)));
    const temporary = paths.join(paths.dirname(target), `.${paths.basename(target)}.ruimte-${crypto.randomUUID()}.tmp`);

    try {
        await writeFile(temporary, bytes, { flag: 'wx', mode: mode ?? 0o666 });
        if (mode !== null) {
            await chmod(temporary, mode);
        }
        await rename(temporary, target);
    } catch (error) {
        await rm(temporary, { force: true });
        throw error;
    }
}

async function copyWhole(from: string, to: string, exclusive: boolean): Promise<void> {
    if (!(await stat(from)).isFile()) {
        throw new ProjectFsError('failed', `${from} is not a file`);
    }
    if (exclusive) {
        // Taken with the call that makes it, so what is removed after a failure is never someone else's file. Only this user reads it until it is whole.
        await (await open(to, 'wx', 0o600)).close();
    }
    try {
        await copyFile(from, exclusive ? to : await targetOf(to));
        await chmod(to, (await stat(from)).mode & 0o7777);
    } catch (error) {
        if (exclusive) {
            await rm(to, { force: true });
        }
        throw error;
    }
}

async function renameTo(from: string, to: string, noReplace: boolean): Promise<void> {
    if (!noReplace) {
        await rename(from, to);

        return;
    }
    // A hard link refuses a taken name in the same call that makes it; a folder has none, so it is looked for first.
    if ((await lstat(from)).isDirectory()) {
        if ((await orAbsent(guarded(() => lstat(to)))) !== null) {
            throw new ProjectFsError('exists', `${to} is already there`);
        }
        await rename(from, to);

        return;
    }
    await link(from, to);
    await unlink(from);
}

function connects(host: string, port: number, timeoutMs: number): Promise<boolean> {
    return new Promise((done) => {
        const socket = createConnection({ host, port });
        const finish = (accepted: boolean): void => {
            socket.destroy();
            done(accepted);
        };

        socket.setTimeout(timeoutMs, () => finish(false));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

/* What a refused start calls the program; nothing for git, and for `gh`, which runs git itself in the folder it starts in. */
function nameOf(paths: PathFlavor, program = ''): string | undefined {
    return program === 'git' || program === 'gh' ? undefined : paths.basename(program);
}

/*
 * The machine's own disk. It has no jail of its own: the callers on the machine keep their own rules
 * (`disk/machine-home.ts`), as they did before the port.
 */
export function createHostFs(seams: HostFsSeams): ProjectFs {
    const paths = seams.platform === 'win32' ? win32 : posix;
    const run: ProjectFs['run'] = async (argv, options) => {
        // Outside `guarded`: a refused start is no failure of the disk, and keeps its own error.
        const cwd = await refuseStartInside(options.cwd, nameOf(paths, argv[0]));

        return await guarded(() => runOnHost(argv, { ...options, cwd }));
    };

    return {
        place: MACHINE_PLACE,
        path: paths,
        toProgram: (path) => path,
        fromProgram: (path) => path,
        stat: (path) => guarded(async () => statOf(await stat(path))),
        lstat: (path) => guarded(async () => statOf(await lstat(path))),
        realpath: (path) => guarded(() => realpath(path)),
        read: (path, options = {}) => guarded(() => readPart(path, options)),
        names: (dir) => guarded(async () => (await readdir(dir, { withFileTypes: true })).map((entry) => ({ name: entry.name, kind: kindOfStats(entry) }))),
        list: (dir, options = {}) => guarded(() => listFolder(paths, dir, options)),
        write: (path, bytes, options) => guarded(() => writeWhole(paths, path, bytes, options)),
        mkdir: (path, options) => guarded(async () => void (await mkdir(path, options))),
        copy: (from, to, { exclusive }) => guarded(() => copyWhole(from, to, exclusive)),
        rename: (from, to, options) => guarded(() => renameTo(from, to, options?.noReplace === true)),
        delete: (path) => guarded(async () => ((await lstat(path)).isDirectory() ? rmdir(path) : unlink(path))),
        deleteTree: (path) => guarded(() => rm(path, { recursive: true })),
        scratch: () => guarded(async () => await realpath(await mkdtemp(paths.join(tmpdir(), 'ruimte-')))),
        watch: (root, options, listener) => watchHost(seams.watch, paths, root, options, listener),
        connect: (host, port, { timeoutMs }) => connects(host, port, timeoutMs),
        run,
        spawn: (argv, options) => collectRun(run, argv, options)
    };
}

export const hostFs: ProjectFs = createHostFs({ watch: SYSTEM_WATCH, platform: process.platform });
