import { constants } from 'node:fs';
import { lstat, open, readlink, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { CodedError } from '@adecore/agents';
import { isWithin } from '@adecore/utils/path';
import { readInsideOnly } from './inside-path.ts';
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

/* A catch for whoever goes on without the program: `answer` stands in for a refused start, and any other failure goes on. */
export function ifInside<Answer>(answer: Answer): (e: unknown) => Answer {
    return (e) => {
        if (e instanceof RunsInsideError) {
            return answer;
        }

        throw e;
    };
}

const known = new Set<InsideFolders>();

/* Has every start of this process mind these folders, until the answer is called. */
export function provideInsideFolders(inside: InsideFolders): () => void {
    known.add(inside);

    return () => {
        known.delete(inside);
    };
}

/*
 * Whether a process inside an environment may change what stands at a real path of this machine, or something in it. Also
 * while nobody can tell.
 */
export function mayBeWrittenInside(real: string): boolean {
    return [...known].some((inside) => {
        const folders = inside.folders();

        return folders === null || folders.some((written) => isWithin(written, real) || isWithin(real, written));
    });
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

/* The git folder of the repository a folder is in, told without starting git; null outside one, and where it cannot be told. */
export async function gitFolderOf(folder: string): Promise<string | null> {
    return await sharedGitFolder(await realOfNearest(folder));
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

// As many links as Linux follows in one path.
const MAX_LINKS = 40;

/* A folder or link on the way to a path by its real place, and the path it is reached for from there. */
interface Passed {
    place: string;
    path: string;
}

/*
 * Every folder and link the system passes on its way to a path, by its real place. A link in a folder a process inside can
 * write leads wherever that process says at that moment, so where it leads now tells nothing.
 */
async function passedOnTheWay(path: string): Promise<Passed[]> {
    const passed: Passed[] = [];
    let { root: current } = parse(path);
    let names = path.slice(current.length).split(sep);

    for (let links = 0; names.length > 0;) {
        const [name = '', ...rest] = names;
        const next = resolve(current, name);
        // A name that is not there yet leads nowhere else.
        const target = next === current ? null : await readlink(next).catch(() => null);

        passed.push({ place: next, path: join(next, ...rest) });

        if (target === null) {
            current = next;
            names = rest;
            continue;
        }

        if (++links > MAX_LINKS) {
            throw new Unreadable();
        }

        const start = isAbsolute(target) ? parse(target).root : current;

        names = [...target.slice(isAbsolute(target) ? start.length : 0).split(sep), ...rest];
        current = start;
    }

    return passed;
}

/*
 * Where a path first enters one of these folders, which are real ones, and how it goes on from there; null when it passes
 * none. From that point on whoever can write the folder decides where the path leads.
 */
export async function entryInto(folders: readonly string[], path: string): Promise<{ folder: string; path: string } | null> {
    for (const { place, path: onward } of await passedOnTheWay(resolve(path))) {
        const folder = folders.find((candidate) => isWithin(candidate, place));

        if (folder !== undefined) {
            return { folder, path: onward };
        }
    }

    return null;
}

/* The folder a process inside can write through which it has a say in what starts in `folder`; null when none has. */
async function reaches(inside: InsideFolders, folders: readonly string[], folder: string, isGit: boolean): Promise<string | null> {
    const checkout = await checkoutOf(folder);
    // Git at the top of a checkout goes into its submodules, and another program into any folder below the one it starts in.
    const top = checkout?.top ?? (isGit ? null : folder);
    const places = checkout === null ? [folder] : [folder, checkout.own, checkout.common];

    const reached = folders.find((written) => (top !== null && isWithin(top, written)) || places.some((place) => isWithin(written, place)));

    if (reached !== undefined) {
        return reached;
    }

    if (checkout === null) {
        return null;
    }

    const worktrees = await Promise.all(inside.worktreeFolders().map((path) => realOfNearest(path)));

    if (worktrees.some((path) => isWithin(path, checkout.own))) {
        return checkout.own;
    }

    const shared = await Promise.all(folders.map(sharedGitFolder));

    return folders[shared.indexOf(checkout.common)] ?? null;
}

/* Where a program may start that was asked for in a folder. */
export type StartPlace =
    // On this machine, in the folder that was judged, by its real path.
    | { kind: 'here'; folder: string }
    // Inside an environment, since a process there can write `written`.
    | { kind: 'inside'; written: string; refusal: string }
    // Nowhere here: the folder is no folder of this machine.
    | { kind: 'only-inside'; refusal: string }
    | { kind: 'unknown'; refusal: string };

/* Where git, or the program called `program`, may start for a folder. Whoever can run it inside asks this and adds which environment that is. */
export async function startPlaceOf(folder: string, program?: string): Promise<StartPlace> {
    const what = program ?? 'Git';
    const only = readInsideOnly(folder);

    if (only !== null) {
        return { kind: 'only-inside', refusal: `${what} does not start here, since ${only.path} exists only inside an environment.` };
    }

    let judged = folder;

    for (const inside of known) {
        const folders = inside.folders();

        if (folders !== null && folders.length === 0) {
            continue;
        }

        try {
            if (folders === null) {
                throw new Unreadable();
            }

            const asked = resolve(folder);
            const passed = await passedOnTheWay(asked);
            judged = await realOfNearest(asked);
            const reached =
                folders.find((written) => passed.some(({ place }) => isWithin(written, place))) ??
                (await reaches(inside, folders, judged, program === undefined));

            if (reached !== null) {
                return {
                    kind: 'inside',
                    written: reached,
                    refusal: `${what} does not start here, since a process inside an environment can write ${reached}. It has to run inside, so use a terminal of the project.`
                };
            }
        } catch {
            return {
                kind: 'unknown',
                refusal: `${what} does not start in ${folder}: Ruimte cannot tell whether a process inside an environment can write there. Use a terminal of the project.`
            };
        }
    }

    return { kind: 'here', folder: judged };
}

/* Why git, or the program called `program`, may not start on this machine in a folder; null when it may. */
export async function startRefusal(folder: string, program?: string): Promise<string | null> {
    const place = await startPlaceOf(folder, program);

    return place.kind === 'here' ? null : place.refusal;
}

/*
 * Throws when a program may not start on this machine in a folder, and answers the folder to start it in: the one that was
 * judged, by its real path, so a link that changes between the two leads nowhere else.
 */
export async function refuseStartInside(folder: string, program?: string): Promise<string> {
    const place = await startPlaceOf(folder, program);

    if (place.kind !== 'here') {
        throw new RunsInsideError('runs-inside', place.refusal);
    }

    return place.folder;
}
