import { dirname, join, resolve } from 'node:path';
import { hostFs } from '../disk/host-fs.ts';
import { readAll } from '../disk/project-fs.ts';
import { realOrNull } from '../disk/real-path.ts';

// A `.git` file and `commondir` hold one path; anything longer is neither.
const MAX_POINTER = 64 * 1024;

/*
 * The repository a folder of the machine is in, told from its files without running git: a program inside may have written
 * its configuration. `folder` is the git folder every checkout of the repository shares. `elsewhere` is a checkout whose
 * `.git` file names a folder that is not on this machine, as one made inside an environment does; `none` is in no repository.
 */
export type RepositoryFolder = { kind: 'none' } | { kind: 'here'; folder: string } | { kind: 'elsewhere'; checkout: string; gitDir: string };

export async function repositoryFolderOf(path: string): Promise<RepositoryFolder> {
    for (let folder = path; ; folder = dirname(folder)) {
        const found = await standsAt(folder);

        if (found !== null || dirname(folder) === folder) {
            return found ?? { kind: 'none' };
        }
    }
}

async function standsAt(checkout: string): Promise<RepositoryFolder | null> {
    const dotGit = join(checkout, '.git');
    const stands = await hostFs.stat(dotGit).catch(() => null);

    if (stands === null) {
        return null;
    }
    if (stands.kind === 'directory') {
        return { kind: 'here', folder: (await realOrNull(dotGit)) ?? dotGit };
    }

    const named = /^gitdir: (.+)$/m.exec((await pointerIn(dotGit)) ?? '')?.[1]?.trim();

    if (named === undefined) {
        return null;
    }

    const own = await realOrNull(resolve(checkout, named));

    if (own === null) {
        return { kind: 'elsewhere', checkout, gitDir: named };
    }

    // A linked worktree names the folder it shares; a submodule has none and is a repository of its own.
    const shared = (await pointerIn(join(own, 'commondir')))?.trim();

    return { kind: 'here', folder: shared ? ((await realOrNull(resolve(own, shared))) ?? own) : own };
}

async function pointerIn(file: string): Promise<string | null> {
    try {
        return new TextDecoder().decode(await readAll(hostFs, file, MAX_POINTER));
    } catch {
        return null;
    }
}
