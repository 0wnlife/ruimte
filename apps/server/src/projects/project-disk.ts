import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import type { DirectoryWatcher, WatchSeams } from '@adecore/agents';
import { isNotFound } from '@adecore/utils/errors';
import { fileExists, writeAtomic } from '@adecore/utils/fs';
import { retryingRename } from '../disk/busy-retry.ts';
import { isAbsent, orAbsent } from '../disk/fs-error.ts';
import { readAll, type ProjectFs } from '../disk/project-fs.ts';

/*
 * The project files' few ways of touching a file system, through a project's `ProjectFs`. The machine's own disk keeps
 * the calls it always made (a durable `writeAtomic`, a rename that waits out a busy file on Windows), so a folder
 * project behaves as before the port; a project inside an environment goes through its file guest.
 */

// A project file, a drawing or a diagram larger than this is no file of ours.
const MAX_PROJECT_FILE = 64 * 1024 * 1024;

export function onMachine(fs: ProjectFs): boolean {
    return fs.place.kind === 'machine';
}

function missing(error: unknown): boolean {
    return isAbsent(error) || isNotFound(error);
}

/* The bytes of a file, or null when it is not there. */
export async function bytesIn(fs: ProjectFs, path: string): Promise<Buffer | null> {
    try {
        return onMachine(fs) ? await readFile(path) : Buffer.from(await readAll(fs, path, MAX_PROJECT_FILE));
    } catch (e) {
        if (missing(e)) {
            return null;
        }
        throw e;
    }
}

export async function textIn(fs: ProjectFs, path: string): Promise<string | null> {
    return (await bytesIn(fs, path))?.toString('utf8') ?? null;
}

export async function makeFolder(fs: ProjectFs, path: string, mode?: number): Promise<void> {
    if (onMachine(fs)) {
        await mkdir(path, { recursive: true, ...(mode === undefined ? {} : { mode }) });

        return;
    }
    await fs.mkdir(path, { recursive: true });
}

/*
 * Through a temporary file and a rename, so a reader never sees half of it; `durable` syncs it on the machine, as the
 * project files are. Inside an environment the guest's rename is the whole guarantee.
 */
export async function writeWhole(fs: ProjectFs, path: string, data: string | Uint8Array, mode = 0o644, durable = false): Promise<void> {
    if (onMachine(fs)) {
        await writeAtomic(path, data, mode, durable ? { durable: true } : undefined);

        return;
    }
    await fs.write(path, typeof data === 'string' ? new TextEncoder().encode(data) : data, { atomic: true, mode });
}

/* A file or an empty folder; one that is not there is fine. */
export async function removeFile(fs: ProjectFs, path: string): Promise<void> {
    if (onMachine(fs)) {
        await rm(path, { force: true });

        return;
    }
    try {
        await fs.delete(path);
    } catch (e) {
        if (!missing(e)) {
            throw e;
        }
    }
}

export async function removeTree(fs: ProjectFs, path: string): Promise<void> {
    if (onMachine(fs)) {
        await rm(path, { recursive: true, force: true });

        return;
    }
    try {
        await fs.deleteTree(path);
    } catch (e) {
        if (!missing(e)) {
            throw e;
        }
    }
}

export async function moveFile(fs: ProjectFs, from: string, to: string): Promise<void> {
    if (onMachine(fs)) {
        await retryingRename(rename)(from, to);

        return;
    }
    await fs.rename(from, to);
}

export async function existsIn(fs: ProjectFs, path: string): Promise<boolean> {
    if (onMachine(fs)) {
        return fileExists(path);
    }

    // A file system that could not answer, such as an ended guest, never says that a file is gone.
    return (await orAbsent(fs.lstat(path))) !== null;
}

export async function isFolderIn(fs: ProjectFs, path: string): Promise<boolean> {
    return fs.stat(path).then(
        (stat) => stat.kind === 'directory',
        () => false
    );
}

/* The names in a folder; throws when the folder cannot be read. */
export async function namesIn(fs: ProjectFs, dir: string): Promise<string[]> {
    if (onMachine(fs)) {
        return readdir(dir);
    }

    return (await fs.names(dir)).map((entry) => entry.name);
}

/*
 * The watch seams of a project's file system: the machine's own as they are, and for one inside an environment its
 * guest's watch, each burst told as one event per path (no name for the folder itself), so every watcher of the project
 * files works the same on both. A burst too large to name says that anything may have changed, and a watch that ended by
 * itself, as when the environment stops, is the watcher's error.
 */
export function watchSeamsOf(fs: ProjectFs, seams: WatchSeams): WatchSeams {
    if (onMachine(fs)) {
        return seams;
    }

    return {
        schedule: seams.schedule,
        watch: (dir, options, listener) => {
            const failures = new Set<(error: Error) => void>();
            const unwatch = fs.watch(dir, options, {
                onChange: (burst) => {
                    if (burst.kind === 'overflow') {
                        listener('change', null);

                        return;
                    }
                    for (const { path } of burst.changes) {
                        const name = fs.path.relative(dir, path);

                        listener('change', name === '' ? null : name);
                    }
                },
                onEnd: (error) => {
                    for (const fail of [...failures]) {
                        fail(error);
                    }
                }
            });
            const watcher: DirectoryWatcher = {
                on: (_event, fail) => {
                    failures.add(fail);

                    return watcher;
                },
                close: unwatch
            };

            return watcher;
        }
    };
}
