import { openSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, readlink, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { isNotFound } from '@adecore/utils/errors';
import { writeAtomic, type WriteAtomicOptions } from '@adecore/utils/fs';
import { isWithin } from '@adecore/utils/path';
import { PROJECT_DIR } from '@ruimte/contracts';
import { retryingRename } from '../disk/busy-retry.ts';
import { mayBeWrittenInside } from '../disk/machine-start.ts';
import { realOrNull } from '../disk/real-path.ts';
import { heldFiles, isLinkInTheWay, readHeldNow, readRegularFile } from './held-files.ts';
import { ProjectError } from './project-error.ts';

/*
 * The one way to the files Ruimte keeps in the `.ruimte` of a project. A person may keep that folder elsewhere by a link,
 * so on a project that runs on the machine they go by their name. A process inside an environment can put such a link there
 * too, and would then choose which files of the person Ruimte reads and writes. So in a folder a process inside can write,
 * a link counts only while it stays in the project's folder, and the file is reached through folders held open.
 */

/* A file of a project a process inside can write: the real folder of the project, and where in it the file really is. */
interface GuardedPlace {
    root: string;
    path: string;
    isThere: boolean;
}

function linkRefusal(link: string, target: string, folder: string): ProjectError {
    return new ProjectError(
        'project-invalid',
        `${link} is a link to ${target}, outside ${folder}. This project runs inside an environment, so Ruimte reads and saves nothing through it. Remove the link, or put the file or folder itself in its place.`
    );
}

/*
 * Where a file of Ruimte really is in a project a process inside can write; null for any other, which goes by its name.
 * Throws for a link that leads out of the project's folder. `link` keeps a link at the end of the path as the link it is.
 */
async function guardedPlaceOf(path: string, link: 'followed' | 'kept' = 'followed'): Promise<GuardedPlace | null> {
    const names = path.split(sep);
    // The last one, since a worktree under `$RUIMTE_HOME` has a `.ruimte` of its own.
    const at = names.lastIndexOf(PROJECT_DIR);

    if (at < 1) {
        return null;
    }

    const folder = names.slice(0, at).join(sep) || sep;
    const root = await realOrNull(folder);

    if (root === null || !mayBeWrittenInside(join(root, PROJECT_DIR))) {
        return null;
    }

    const parts = names.slice(at);
    let current = root;

    for (const [index, part] of parts.entries()) {
        const next = join(current, part);
        const info = await lstat(next).catch((e: unknown) => (isNotFound(e) ? null : Promise.reject(e)));

        if (info === null) {
            return { root, path: join(next, ...parts.slice(index + 1)), isThere: false };
        }
        if (!info.isSymbolicLink() || (link === 'kept' && index === parts.length - 1)) {
            current = next;
            continue;
        }

        const real = await realOrNull(next);

        if (real === null || !isWithin(root, real)) {
            throw linkRefusal(join(folder, relative(root, next)), await readlink(next).catch(() => 'another place'), folder);
        }

        current = real;
    }

    return { root, path: current, isThere: true };
}

/* Runs `work` on a place, with a link that appeared since it was looked at told as what it is. */
async function heldAt<T>({ root, path }: GuardedPlace, work: (files: ReturnType<typeof heldFiles>, path: string) => Promise<T>): Promise<T> {
    try {
        return await work(heldFiles(root), path);
    } catch (e) {
        if (isLinkInTheWay(e)) {
            throw new ProjectError('project-invalid', `${path} became a link while Ruimte used it, so nothing was read or saved there. Try again.`);
        }

        throw e;
    }
}

/* Throws when a file or folder of Ruimte is reached through a link that a process inside may have put there. */
export async function refuseLinkOut(path: string): Promise<void> {
    await guardedPlaceOf(path);
}

/*
 * The bytes of a file, or null where there is none. With `maxBytes`, for a file anyone may have put there, a larger one is
 * refused with `FileTooLarge`, and one that is no regular file too, which could be a fifo that never answers.
 */
export async function readOwnBytes(path: string, maxBytes?: number): Promise<Buffer | null> {
    const place = await guardedPlaceOf(path);

    if (place !== null) {
        return place.isThere ? await heldAt(place, (files, real) => files.readBytes(real, maxBytes)) : null;
    }

    try {
        return maxBytes === undefined ? await readFile(path) : readRegularFile(path, (flags) => openSync(path, flags), maxBytes);
    } catch (e) {
        if (isNotFound(e)) {
            return null;
        }
        throw e;
    }
}

export async function readOwnText(path: string): Promise<string | null> {
    return (await readOwnBytes(path))?.toString('utf8') ?? null;
}

// Far past any settings file, and little enough to read while everything else waits.
const MAX_NOW_BYTES = 4 * 1024 * 1024;

/*
 * `readOwnText` for a caller that cannot wait, with the same rule for links; null also for a file that is not to be read. The
 * daemon stands still until this answers, so it takes no fifo, no device and nothing over `MAX_NOW_BYTES`.
 */
export function readOwnTextNow(path: string): string | null {
    const names = path.split(sep);
    const at = names.lastIndexOf(PROJECT_DIR);

    try {
        const root = realpathSync(names.slice(0, at).join(sep) || sep);

        if (at < 1 || !mayBeWrittenInside(join(root, PROJECT_DIR))) {
            return readRegularFile(path, (flags) => openSync(path, flags), MAX_NOW_BYTES)?.toString('utf8') ?? null;
        }

        const real = realpathSync(path);

        // Opened from the root down without following a link, so one put there since is none that is followed.
        return isWithin(root, real) ? (readHeldNow(root, real, MAX_NOW_BYTES)?.toString('utf8') ?? null) : null;
    } catch {
        return null;
    }
}

/* Puts a whole file in place, and makes the folders it needs. */
export async function writeOwnFile(path: string, content: string | Uint8Array, mode?: number, options?: WriteAtomicOptions): Promise<void> {
    // A link at the end counts too: the write would replace it, and with it a file the person keeps elsewhere.
    const place = await guardedPlaceOf(path);

    if (place === null) {
        await mkdir(dirname(path), { recursive: true });
        await writeAtomic(path, content, mode, options);
        return;
    }

    await heldAt(place, (files, real) => files.write(real, content, mode));
}

export async function makeOwnFolder(path: string): Promise<void> {
    const place = await guardedPlaceOf(path);

    await (place === null ? mkdir(path, { recursive: true }) : heldAt(place, (files, real) => files.makeFolder(real)));
}

/* The names in a folder of Ruimte; none where there is no folder. */
export async function ownNamesIn(path: string): Promise<string[]> {
    const place = await guardedPlaceOf(path);

    try {
        return await readdir(place?.path ?? path);
    } catch (e) {
        if (isNotFound(e)) {
            return [];
        }
        throw e;
    }
}

/*
 * Takes a file away; one that is not there is fine, and a link goes as the link it is. With `durable` it stays gone after a
 * crash, which it does either way where folders are held open.
 */
export async function removeOwnFile(path: string, { durable = false } = {}): Promise<void> {
    const place = await guardedPlaceOf(path, 'kept');

    if (place === null) {
        await rm(path, { force: true });

        if (durable) {
            await syncFolder(dirname(path));
        }
    } else if (place.isThere) {
        await heldAt(place, (files, real) => files.remove(real));
    }
}

/* A folder cannot be synced on Windows. */
async function syncFolder(path: string): Promise<void> {
    if (process.platform === 'win32') {
        return;
    }

    const folder = await open(path, 'r');

    try {
        await folder.sync();
    } finally {
        await folder.close();
    }
}

/* Takes a folder away with all in it, once the way to it was judged. */
export async function removeOwnFolder(path: string): Promise<void> {
    const place = await guardedPlaceOf(path, 'kept');

    await rm(place?.path ?? path, { recursive: true, force: true });
}

/* Gives a file another name in its own folder. */
export async function renameOwnFile(path: string, name: string): Promise<void> {
    const place = await guardedPlaceOf(path, 'kept');

    await (place === null ? retryingRename(rename)(path, join(dirname(path), basename(name))) : heldAt(place, (files, real) => files.rename(real, name)));
}
