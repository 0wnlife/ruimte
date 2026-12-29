import { bestEffort } from '../best-effort.ts';
import { orAbsent, ProjectFsError } from './fs-error.ts';
import type { FsStat, ProjectFs } from './project-fs.ts';

interface Entry {
    path: string;
    stat: FsStat;
}

/*
 * An entry and everything below it, a folder before what is in it. Only plain files and folders: what a link leads to may
 * lie outside the tree, and the port makes no links, so a tree that holds one is refused whole. So is one with a name this
 * machine cannot spell, which would be removed without a copy.
 */
async function survey(fs: ProjectFs, path: string): Promise<Entry[]> {
    const stat = await fs.lstat(path);

    if (stat.kind === 'file') {
        return [{ path, stat }];
    }
    if (stat.kind !== 'directory') {
        throw new ProjectFsError(
            'failed',
            `${path} is ${stat.kind === 'symlink' ? 'a link' : 'no file or folder'}, which cannot go to another mount, so nothing was moved`
        );
    }

    const entries: Entry[] = [{ path, stat }];

    for (const { name } of await fs.names(path, { whole: true })) {
        entries.push(...(await survey(fs, fs.path.join(path, name))));
    }

    return entries;
}

async function copyEntries(fs: ProjectFs, entries: readonly Entry[], from: string, to: string): Promise<void> {
    for (const { path, stat } of entries) {
        const target = fs.path.join(to, fs.path.relative(from, path));

        if (stat.kind === 'directory') {
            // The bits it had, and its own user may always fill it.
            await fs.mkdir(target, { recursive: false, mode: stat.mode | 0o700 });
        } else {
            await fs.copy(path, target, { exclusive: true });
        }
    }
}

/* Whether two surveys of one tree saw the same: every name, and every file as it was. */
function isUnchanged(before: readonly Entry[], after: readonly Entry[]): boolean {
    const stampsOf = (entries: readonly Entry[]): string[] =>
        entries
            .map(({ path, stat: { kind, identity, size, mtimeMs } }) => JSON.stringify([path, kind, identity, ...(kind === 'file' ? [size, mtimeMs] : [])]))
            .sort();

    return Bun.deepEquals(stampsOf(before), stampsOf(after));
}

/*
 * Moves an entry to a name that is free. A project's folder, a worktree root and a folder in either may each be a mount
 * of its own, which no rename crosses, so there it is copied: beside the target first, and the source goes only once
 * the whole copy stands under its name and the source is still what was copied.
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
        const entries = await survey(fs, from);

        await copyEntries(fs, entries, from, aside);
        if (!isUnchanged(entries, await survey(fs, from))) {
            throw new ProjectFsError('failed', `${from} changed while it was copied to another mount, so nothing was moved`);
        }
        await fs.rename(aside, to, { noReplace: true });
    } catch (e) {
        await bestEffort(`Removing the unfinished copy ${aside}`, orAbsent(fs.deleteTree(aside)));
        throw e;
    }

    await fs.deleteTree(from);
}
