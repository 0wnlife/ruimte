import { splitLines } from '@adecore/merge';
import { gitPaths, realOfGit } from '../git/executor.ts';
import { git, runGit } from '../git/run.ts';

/* Past this a file gets no provenance: its lines are not read. */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/* The lines of a file as a version held it; a file that was not there has none, and null is a version this could not read. */
type VersionLines = string[] | null;

/* Where a path leads on the file system git runs on in this call, or the path itself when it is not there. */
export async function realOrSelfOnGit(path: string): Promise<string> {
    return (await realOfGit(path)) ?? path;
}

/* The same through the nearest folder that is there, with the rest of the names after it, for a path that may be gone. */
export async function realOfNearestOnGit(path: string): Promise<string> {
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

/* The path git has a file under. Git names its root with every symlink resolved, while `path` is spelled as the project was opened. */
export async function pathInRepository(top: string, path: string): Promise<string> {
    const paths = gitPaths();
    const [root, folder] = await Promise.all([realOrSelfOnGit(top), realOrSelfOnGit(paths.dirname(path))]);

    return paths.relative(root, paths.join(folder, paths.basename(path)));
}

async function blobLines(top: string, sha: string): Promise<VersionLines> {
    const size = await git(['cat-file', '-s', sha], top);
    if (size === null || Number(size.trim()) > MAX_TEXT_BYTES) {
        return null;
    }
    const content = await git(['cat-file', 'blob', sha], top);
    return content === null || content.includes('\0') ? null : splitLines(content);
}

/* The blob a tree holds at `path`: its sha, '' when the tree has no such file, null when git cannot tell. */
async function blobIn(top: string, tree: string, path: string): Promise<string | null> {
    const listed = await runGit(['ls-tree', '-z', tree, '--', path], top);
    if (listed.code !== 0) {
        return null;
    }
    return listed.stdout === '' ? '' : (/^\d+ blob ([0-9a-f]+)\t/.exec(listed.stdout)?.[1] ?? null);
}

/* The file as a git tree held it, for the tree a turn started from; `path` is relative to the repository. */
export async function linesInTree(top: string, tree: string, path: string): Promise<VersionLines> {
    const sha = await blobIn(top, tree, path);
    return sha === '' ? [] : sha === null ? null : blobLines(top, sha);
}

/* The file at the head of its checkout: null when git does not hold it (untracked, or no commit yet). */
export async function linesAtHead(top: string, path: string): Promise<VersionLines> {
    const sha = await blobIn(top, 'HEAD', path);
    return sha ? blobLines(top, sha) : null;
}

/*
 * The files a move of HEAD touched, relative to the repository. Null when either commit is gone
 * (a rebase or a reset can leave the old one to garbage collection), since then nothing can be told apart.
 */
export async function filesBetweenCommits(top: string, before: string, after: string): Promise<Set<string> | null> {
    for (const commit of [before, after]) {
        if ((await runGit(['cat-file', '-e', `${commit}^{commit}`], top)).code !== 0) {
            return null;
        }
    }
    const listed = await runGit(['diff', '--name-only', '-z', before, after], top);
    return listed.code === 0 ? new Set(listed.stdout.split('\0').filter((path) => path !== '')) : null;
}
