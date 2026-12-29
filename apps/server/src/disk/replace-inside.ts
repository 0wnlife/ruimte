import { bestEffort } from '../best-effort.ts';
import { errorText } from '../error-text.ts';
import { moveToInsideTrash } from './inside-trash.ts';
import { moveInside } from './move-inside.ts';
import type { ProjectFs } from './project-fs.ts';

/*
 * Moves an entry over the file at `target`. The old file is set aside next to the target first, in a hidden folder that
 * keeps its name for the trash of `root`, and comes back when the move fails, so a move that failed never costs it its place.
 */
export async function replaceInside(fs: ProjectFs, root: string, source: string, target: string): Promise<void> {
    const holder = fs.path.join(fs.path.dirname(target), `.ruimte-overwrite-${crypto.randomUUID()}`);
    const aside = fs.path.join(holder, fs.path.basename(target));

    await fs.mkdir(holder, { recursive: false });
    try {
        await fs.rename(target, aside, { noReplace: true });
    } catch (e) {
        await bestEffort(`Removing ${holder}`, fs.delete(holder));
        throw e;
    }
    try {
        await moveInside(fs, source, target);
    } catch (e) {
        // Whatever took the name in between stays, and the old file waits in its hidden folder.
        await orLeft(aside, async () => {
            await fs.rename(aside, target, { noReplace: true });
            await fs.delete(holder);
        });
        throw e;
    }
    // Losing the replaced file is worse than a leftover, so it stays in its hidden folder when the trash does not take it.
    await orLeft(aside, async () => {
        await moveToInsideTrash(fs, root, aside);
        await fs.delete(holder);
    });
}

/* Takes the file that was set aside to where it belongs, and says where it still is when that fails. */
async function orLeft(aside: string, take: () => Promise<void>): Promise<void> {
    try {
        await take();
    } catch (e) {
        console.warn(`A file that was replaced could not be moved from ${aside}: ${errorText(e)}`);
    }
}
