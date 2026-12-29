import { isAbsent, orAbsent, ProjectFsError } from '../disk/fs-error.ts';
import { readAll, type FsKind } from '../disk/project-fs.ts';
import { currentGit, gitNative, gitPaths, realOfGit } from './executor.ts';

/*
 * The files of a repository as the executor in effect reaches them (`executor.ts`). What git itself keeps there
 * (`MERGE_HEAD`, the index) is read this way too. A file that is not there is an answer; one that could not be asked
 * about throws, so nobody takes a worktree or a hook for gone because an environment did not answer.
 */

// What a repository file read here is ever allowed to be; the callers keep tighter caps of their own.
const MAX_REPO_FILE = 64 * 1024 * 1024;

export async function repoFileExists(path: string): Promise<boolean> {
    return (await repoKind(path)) !== null;
}

export async function repoKind(path: string, follow = true): Promise<FsKind | null> {
    const fs = currentGit().fs;

    return (await orAbsent(follow ? fs.stat(path) : fs.lstat(path)))?.kind ?? null;
}

/* A file's bytes, or null when it is not there. One larger than `maxBytes` fails with `too-large`. */
export async function readRepoFile(path: string, maxBytes = MAX_REPO_FILE): Promise<Uint8Array | null> {
    return await orAbsent(readAll(currentGit().fs, path, maxBytes));
}

export async function readRepoText(path: string, maxBytes = MAX_REPO_FILE): Promise<string | null> {
    const bytes = await readRepoFile(path, maxBytes);

    return bytes === null ? null : new TextDecoder().decode(bytes);
}

export async function writeRepoText(path: string, text: string): Promise<void> {
    await currentGit().fs.write(path, new TextEncoder().encode(text), { atomic: false });
}

/* Removes a file; one that is not there is no failure. */
export async function removeRepoFile(path: string): Promise<void> {
    await orAbsent(currentGit().fs.delete(path));
}

/*
 * Refuses the removal of a folder in which an environment shows one of this machine: it would go through there, whatever
 * the folder of the machine holds.
 */
export function refuseHoldingMachine(path: string): void {
    const [shown] = currentGit().fs.machineFoldersIn(path);

    if (shown !== undefined) {
        throw new ProjectFsError('failed', `${path} holds a folder of this machine at ${shown.at}, so it is not removed from inside an environment`);
    }
}

/* A folder with everything in it, or a file; one that is not there is no failure. */
export async function removeRepoTree(path: string): Promise<void> {
    refuseHoldingMachine(path);
    await orAbsent(currentGit().fs.deleteTree(path));
}

/*
 * The mode of a folder that holds worktrees. Another user may run in an environment that shows a folder of the machine, and
 * a folder only that one may read is closed to the machine.
 */
export function worktreeFolderMode(): number | undefined {
    return currentGit().fs.place.kind === 'mounted' ? undefined : 0o700;
}

export async function makeRepoFolder(path: string, mode?: number): Promise<void> {
    await currentGit().fs.mkdir(path, { recursive: true, mode });
}

/* Makes one folder that was not there; false when something stands at the path already. */
export async function makeNewRepoFolder(path: string, mode?: number): Promise<boolean> {
    try {
        await currentGit().fs.mkdir(path, { recursive: false, mode });

        return true;
    } catch (error) {
        if (error instanceof ProjectFsError && error.code === 'exists') {
            return false;
        }

        throw error;
    }
}

/* Removes a folder only while it is empty; anything else stays without a word. */
export async function removeEmptyRepoFolder(path: string): Promise<void> {
    if ((await repoKind(path, false)) !== 'directory') {
        return;
    }
    try {
        await currentGit().fs.delete(path);
    } catch (error) {
        if (!isAbsent(error) && !(error instanceof ProjectFsError && error.code === 'exists')) {
            throw error;
        }
    }
}

/* Copies one file over another on the file system git runs on. */
export async function copyRepoFile(from: string, to: string): Promise<void> {
    await currentGit().fs.copy(from, to, { exclusive: false });
}

/* `realOfNearest` of `disk/real-path.ts` on the file system git runs on. */
export async function realOfNearestGit(path: string): Promise<string> {
    const paths = gitPaths();
    const rest: string[] = [];
    let current = path;

    while (true) {
        const real = await realOfGit(current);

        if (real !== null) {
            return paths.join(real, ...rest.reverse());
        }

        const parent = paths.dirname(current);

        if (parent === current) {
            return path;
        }

        rest.push(paths.basename(current));
        current = parent;
    }
}

/* A path git printed, which is relative to `cwd` unless git wrote it absolute, in the executor's flavor. */
export function gitPrinted(cwd: string, printed: string): string {
    const paths = gitPaths();

    return paths.isAbsolute(printed) ? gitNative(printed) : paths.join(cwd, printed);
}
