import { orAbsent } from '../disk/fs-error.ts';
import { cacheKey } from '../disk/fs-place.ts';
import { readAll, type ProjectFs } from '../disk/project-fs.ts';

/*
 * Every git the daemon starts. A clone may hold a folder laid out as a bare repository, and git would take its
 * configuration, commands to run included, for the person's own. Git before 2.38 does not know the setting.
 */
export const GIT = ['git', '-c', 'safe.bareRepository=explicit'] as const;

/* Whether git ended because of the setting above, whose name it keeps in every language. */
export function refusedAsBare(code: number, stderr: string): boolean {
    return code === 128 && stderr.includes('safe.bareRepository');
}

// What told each trusted folder apart, so another folder that later stands at its path is not trusted with it.
const trusted = new Map<string, string>();

// A file of git's that holds one path; anything longer is not one.
const MAX_POINTER = 64 * 1024;

/* Trusts a folder for as long as it is the same one. Only for a folder git itself named or `hasWorktreeOfItsOwn` found. */
export async function trustGitFolder(fs: ProjectFs, folder: string): Promise<void> {
    const found = await orAbsent(fs.stat(folder));

    if (found !== null) {
        trusted.set(cacheKey(fs.place, folder), found.identity);
    }
}

export async function isTrustedGitFolder(fs: ProjectFs, folder: string): Promise<boolean> {
    const known = trusted.get(cacheKey(fs.place, folder));

    if (known !== undefined && known === (await orAbsent(fs.stat(folder)))?.identity) {
        return true;
    }

    if (!(await hasWorktreeOfItsOwn(fs, folder))) {
        return false;
    }

    // Removing the last worktree still needs the repository after nothing points at it anymore.
    await trustGitFolder(fs, folder);

    return true;
}

/*
 * Whether a worktree elsewhere belongs to the bare repository at `folder`, which makes it one a person set up: a
 * worktree points back from a file named `.git`, and git never checks out a file of that name. A symlink it does
 * check out, so every path is followed to its end and the entry has to be in the folder itself.
 */
async function hasWorktreeOfItsOwn(fs: ProjectFs, folder: string): Promise<boolean> {
    const own = await orAbsent(fs.realpath(folder));

    if (own === null) {
        return false;
    }

    const entries = fs.path.join(own, 'worktrees');

    for (const { name } of (await orAbsent(fs.names(entries))) ?? []) {
        const entry = fs.path.join(entries, name);
        const pointer = await namedIn(fs, fs.path.join(entry, 'gitdir'), /^(.+)$/m);

        if (pointer !== null && fs.path.basename(pointer) === '.git' && (await namedIn(fs, pointer, /^gitdir: (.+)$/m)) === entry) {
            return true;
        }
    }

    return false;
}

/*
 * Where the path a file of git's names ends up, which may be relative to the folder that file is really in. Null for
 * anything that cannot be read, since a folder that cannot show it is trusted is not.
 */
async function namedIn(fs: ProjectFs, file: string, pattern: RegExp): Promise<string | null> {
    try {
        const named = pattern.exec(new TextDecoder().decode(await readAll(fs, file, MAX_POINTER)))?.[1]?.trim();

        return named ? await fs.realpath(fs.path.resolve(fs.path.dirname(file), fs.fromProgram(named))) : null;
    } catch {
        return null;
    }
}
