import { copyFile, mkdir } from 'node:fs/promises';
import { hasErrorCode } from '@adecore/utils/errors';
import { ProjectFsError, readAll } from '../disk/project-fs.ts';
import { currentGit, gitInside, gitNative, gitPaths, realOfGit } from './run.ts';

/*
 * The files of a repository as the executor in effect reaches them (`run.ts`): the machine's disk, or an
 * environment's through its `ProjectFs`. What git itself keeps there (`MERGE_HEAD`, the index) is read this way too.
 */

// What a repository file read here is ever allowed to be; the callers keep tighter caps of their own.
const MAX_REPO_FILE = 64 * 1024 * 1024;

export async function repoFileExists(path: string): Promise<boolean> {
    return await currentGit()
        .fs.stat(path)
        .then(
            () => true,
            () => false
        );
}

export async function repoKind(path: string, follow = true): Promise<'file' | 'directory' | 'symlink' | 'other' | null> {
    const fs = currentGit().fs;

    return await (follow ? fs.stat(path) : fs.lstat(path)).then(
        (stat) => stat.kind,
        () => null
    );
}

/* A file's bytes, or null when it is not there or larger than `maxBytes`. */
export async function readRepoFile(path: string, maxBytes = MAX_REPO_FILE): Promise<Uint8Array | null> {
    return await readAll(currentGit().fs, path, maxBytes).catch(() => null);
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
    try {
        await currentGit().fs.delete(path);
    } catch (error) {
        if (!(error instanceof ProjectFsError && error.code === 'not-found')) {
            throw error;
        }
    }
}

/* A folder with everything in it, or a file; one that is not there is no failure. */
export async function removeRepoTree(path: string): Promise<void> {
    try {
        await currentGit().fs.deleteTree(path);
    } catch (error) {
        if (!(error instanceof ProjectFsError && error.code === 'not-found')) {
            throw error;
        }
    }
}

/* `mode` holds on the machine only; inside an environment the folder gets what the user there makes it with. */
export async function makeRepoFolder(path: string, mode?: number): Promise<void> {
    if (gitInside()) {
        await currentGit().fs.mkdir(path, { recursive: true });
    } else {
        await mkdir(path, { recursive: true, ...(mode === undefined ? {} : { mode }) });
    }
}

/* Makes one folder that was not there; false when something stands at the path already. */
export async function makeNewRepoFolder(path: string, mode?: number): Promise<boolean> {
    try {
        if (gitInside()) {
            await currentGit().fs.mkdir(path, { recursive: false });
        } else {
            await mkdir(path, mode === undefined ? {} : { mode });
        }

        return true;
    } catch (error) {
        if (hasErrorCode(error, 'EEXIST') || (error instanceof ProjectFsError && error.code === 'exists')) {
            return false;
        }

        throw error;
    }
}

/* Removes a folder only while it is empty; anything else stays without a word. */
export async function removeEmptyRepoFolder(path: string): Promise<void> {
    if ((await repoKind(path, false)) === 'directory') {
        await currentGit()
            .fs.delete(path)
            .catch(() => undefined);
    }
}

/* Copies one file over another on the file system git runs on. */
export async function copyRepoFile(from: string, to: string): Promise<void> {
    if (!gitInside()) {
        await copyFile(from, to);
        return;
    }

    const copied = await currentGit().fs.spawn(['cp', '--', from, to], { cwd: gitPaths().dirname(to) });

    if (copied.code !== 0) {
        throw new Error(copied.stderr.trim() || 'cp failed');
    }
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
