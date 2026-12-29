import { bestEffort } from '../best-effort.ts';
import { orAbsent, ProjectFsError } from './fs-error.ts';
import type { FsKind, ProjectFs } from './project-fs.ts';

/*
 * Copies an entry to a name that is free, file by file. Only plain files and folders: what a link leads to may lie
 * outside the tree, and the port makes no links, so a tree that holds one is refused whole.
 */
async function copyTree(fs: ProjectFs, from: string, to: string, kind: FsKind): Promise<void> {
    if (kind === 'file') {
        await fs.copy(from, to, { exclusive: true });

        return;
    }
    if (kind !== 'directory') {
        throw new ProjectFsError(
            'failed',
            `${from} is ${kind === 'symlink' ? 'a link' : 'no file or folder'}, which cannot go to another mount, so nothing was moved`
        );
    }

    // The bits it had, and its own user may always fill it.
    await fs.mkdir(to, { recursive: false, mode: (await fs.lstat(from)).mode | 0o700 });

    // Every name, since a list may be cut short and what it leaves out would be removed without a copy.
    for (const entry of await fs.names(from)) {
        await copyTree(fs, fs.path.join(from, entry.name), fs.path.join(to, entry.name), entry.kind);
    }
}

/*
 * Moves an entry to a name that is free. A project's folder, a worktree root and a folder in either may each be a mount
 * of its own, which no rename crosses, so there it is copied: beside the target first, and the source goes only once
 * the whole copy stands under its name.
 */
export async function moveInside(fs: ProjectFs, from: string, to: string): Promise<void> {
    try {
        await fs.rename(from, to, { noReplace: true });

        return;
    } catch (e) {
        if (!(e instanceof ProjectFsError && e.code === 'cross-device')) {
            throw e;
        }
    }

    const aside = fs.path.join(fs.path.dirname(to), `.${fs.path.basename(to)}.ruimte-${crypto.randomUUID()}.tmp`);

    try {
        await copyTree(fs, from, aside, (await fs.lstat(from)).kind);
        await fs.rename(aside, to, { noReplace: true });
    } catch (e) {
        await bestEffort(`Removing the unfinished copy ${aside}`, orAbsent(fs.deleteTree(aside)));
        throw e;
    }

    await fs.deleteTree(from);
}
