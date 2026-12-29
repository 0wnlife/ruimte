import { constants } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { CodedError } from '@adecore/agents';
import { isWithin } from '@adecore/utils/path';
import { realOfNearest, realOrNull } from './real-path.ts';

/*
 * Whether a program may start on this machine in a folder. A process inside an environment can write its project's
 * folder, and with it what git, a language server or an agent CLI runs there: a hook, a filter, a plugin. Started here,
 * that would run as the person, outside the environment. So in such a folder nothing starts on this machine; it belongs
 * inside, where the project's terminals are. Whoever starts a program asks here first, and nowhere else.
 */

/* The folders processes inside environments can write, as one daemon knows them. */
export interface InsideFolders {
    /* Their real paths, none while nothing runs in an environment. Null when that cannot be told. */
    folders(): readonly string[] | null;
    /*
     * Where the worktrees of this machine are. The git folder of a worktree never lies there itself, so one that does was
     * put there by whoever works in it.
     */
    worktreeFolders(): readonly string[];
}

/* A program that did not start here, since a process inside an environment can write the folder. */
export class RunsInsideError extends CodedError<'runs-inside'> {}

/* For a read whose failure means nothing is there: a refused start is no such answer, so it goes on to whoever asked. */
export function nullUnlessInside(e: unknown): null {
    if (e instanceof RunsInsideError) {
        throw e;
    }

    return null;
}

/* For a list that something else goes on without, such as the worktrees beside a project's folder: none where git may not start. */
export function noneIfInside(e: unknown): [] {
    if (e instanceof RunsInsideError) {
        return [];
    }

    throw e;
}

const known = new Set<InsideFolders>();

/* Has every start of this process mind these folders, until the answer is called. */
export function provideInsideFolders(inside: InsideFolders): () => void {
    known.add(inside);

    return () => {
        known.delete(inside);
    };
}

/* A checkout as its files say it is: its top, its own git folder and the one its worktrees share. */
interface Checkout {
    top: string;
    own: string;
    common: string;
}

// A `.git` file or a `commondir` holds one path; anything longer is no such file.
const MAX_POINTER_BYTES = 8 * 1024;

/* A git file that is there and names no folder, so nobody can say which repository this is. */
class Unreadable extends Error {}

/*
 * The folder a git file names, after `word`. A process inside may have made the file a pipe or a link to a device, so only
 * a plain file is read, and no more of it than a path takes.
 */
async function folderNamedIn(file: string, word: string): Promise<string> {
    // Windows has no such flag and no pipe by a path like this one.
    const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => null);

    if (handle === null) {
        throw new Unreadable();
    }

    try {
        const { size } = await handle.stat().then((found) => (found.isFile() ? found : { size: Infinity }));

        if (size > MAX_POINTER_BYTES) {
            throw new Unreadable();
        }

        const text = Buffer.alloc(size);
        await handle.read(text, 0, size, 0);
        const line = text.toString('utf8').trim();
        const named = line.startsWith(word) ? line.slice(word.length).trim() : '';
        const real = named === '' ? null : await realOrNull(resolve(dirname(file), named));

        if (real === null) {
            throw new Unreadable();
        }

        return real;
    } finally {
        await handle.close();
    }
}

async function isThere(path: string): Promise<boolean> {
    return (await lstat(path).catch(() => null)) !== null;
}

async function isFolder(path: string): Promise<boolean> {
    return (await stat(path).catch(() => null))?.isDirectory() === true;
}

async function checkoutWith(own: string, top: string): Promise<Checkout> {
    const pointer = join(own, 'commondir');

    return { top, own, common: (await isThere(pointer)) ? await folderNamedIn(pointer, '') : own };
}

/* The checkout or bare repository a real folder is in, found the way git finds it but without starting git; null outside one. */
async function checkoutOf(folder: string): Promise<Checkout | null> {
    for (let current = folder; ; current = dirname(current)) {
        const git = join(current, '.git');

        if (await isThere(git)) {
            const own = (await isFolder(git)) ? await realOrNull(git) : await folderNamedIn(git, 'gitdir:');

            if (own === null) {
                throw new Unreadable();
            }

            return await checkoutWith(own, current);
        }

        if ((await isThere(join(current, 'HEAD'))) && ((await isFolder(join(current, 'objects'))) || (await isThere(join(current, 'commondir'))))) {
            return await checkoutWith(current, current);
        }

        if (dirname(current) === current) {
            return null;
        }
    }
}

/* The git folder a folder that can be written inside shares with its other worktrees, which are then no safer than it is. */
async function sharedGitFolder(folder: string): Promise<string | null> {
    try {
        return (await checkoutOf(folder))?.common ?? null;
    } catch {
        // The folder itself is judged by its path, whatever its git files say.
        return null;
    }
}

async function reaches(inside: InsideFolders, folders: readonly string[], folder: string, isGit: boolean): Promise<boolean> {
    const checkout = await checkoutOf(folder);
    // Git at the top of a checkout goes into its submodules, and another program into any folder below the one it starts in.
    const top = checkout?.top ?? (isGit ? null : folder);
    const places = checkout === null ? [folder] : [folder, checkout.own, checkout.common];

    if (folders.some((written) => (top !== null && isWithin(top, written)) || places.some((place) => isWithin(written, place)))) {
        return true;
    }

    if (checkout === null) {
        return false;
    }

    const worktrees = await Promise.all(inside.worktreeFolders().map((path) => realOfNearest(path)));

    if (worktrees.some((path) => isWithin(path, checkout.own))) {
        return true;
    }

    return (await Promise.all(folders.map(sharedGitFolder))).includes(checkout.common);
}

/* Why git, or the program called `program`, may not start on this machine in a folder; null when it may. */
export async function startRefusal(folder: string, program?: string): Promise<string | null> {
    const what = program ?? 'Git';

    for (const inside of known) {
        const folders = inside.folders();

        if (folders !== null && folders.length === 0) {
            continue;
        }

        try {
            if (folders === null) {
                throw new Unreadable();
            }

            if (await reaches(inside, folders, await realOfNearest(resolve(folder)), program === undefined)) {
                return `${what} for this project runs inside its environment. That is not built yet, so use a terminal of the project.`;
            }
        } catch {
            return `${what} does not start in ${folder}: Ruimte cannot tell whether a process inside an environment can write there. Use a terminal of the project.`;
        }
    }

    return null;
}

/* Throws when a program may not start on this machine in a folder. */
export async function refuseStartInside(folder: string, program?: string): Promise<void> {
    const refusal = await startRefusal(folder, program);

    if (refusal !== null) {
        throw new RunsInsideError('runs-inside', refusal);
    }
}
