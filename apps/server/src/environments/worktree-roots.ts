import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import type { PlaceKey } from '../disk/place-key.ts';
import { JsonFileStore } from '../json-file-store.ts';
import { insideWorktreeRoot, type WorktreeRootOf } from './location.ts';

/*
 * Prints, for each `<folder> <default root>` pair, whether the folder is there (`missing` when not), whether its
 * default worktree root already holds something (`holds`), else whether the user processes run as may make it:
 * `writable` when the nearest folder that exists on the way up is one it may write in, `refused` otherwise.
 */
export const WORKTREE_PROBE_SCRIPT =
    'while [ $# -gt 1 ]; do d="$1"; r="$2"; shift 2; ' +
    'if [ ! -d "$d" ]; then echo missing; continue; fi; ' +
    'if [ -d "$r" ] && [ -n "$(ls -A -- "$r" 2>/dev/null)" ]; then echo holds; continue; fi; ' +
    'p="$r"; while [ ! -e "$p" ]; do p=$(dirname -- "$p"); done; ' +
    'if [ -d "$p" ] && [ -w "$p" ]; then echo writable; else echo refused; fi; done';

// Per instance (`locationKey`), each folder's worktree root, as it was decided once.
const RootsSchema = z.record(z.string(), z.record(z.string(), z.string()));
type Roots = z.infer<typeof RootsSchema>;

/*
 * The worktree root of every folder inside an instance, decided once per instance and folder and kept under
 * `$RUIMTE_HOME/environment-worktrees.json`, so worktrees made earlier are found again after a restart: beside the folder
 * (`insideWorktreeRoot`) when the user processes run as may make it there or it already holds something, else under that
 * user's home inside, since a folder such as `/workspaces` is often the system's. A folder not decided yet goes beside
 * it. A person's own worktree folder inside (`Worktrees.rootsInside`) still wins over either.
 */
export class InsideWorktreeRoots {
    private readonly store: JsonFileStore<Roots>;
    private readonly roots: Roots;

    // Absent keeps the decisions in memory, as a test does.
    constructor(path?: string) {
        this.store = new JsonFileStore(path, RootsSchema, 'worktree roots inside are decided again');
        this.roots = this.store.read() ?? {};
    }

    readonly rootOf: WorktreeRootOf = (place, path) => {
        const folder = posix.resolve(path);

        return this.roots[place]?.[folder] ?? insideWorktreeRoot(folder);
    };

    /*
     * Decides the root of each folder not decided yet, through `probe` (`WORKTREE_PROBE_SCRIPT` with its arguments, run as
     * the user processes run as). A probe that fails, a folder that is not there and an answer not understood decide
     * nothing, so the next time asks again. `home` is that user's home inside.
     */
    async decide(place: PlaceKey, paths: readonly string[], home: string, probe: (args: string[]) => Promise<string>): Promise<void> {
        const undecided = [...new Set(paths.map((path) => posix.resolve(path)))].filter((folder) => this.roots[place]?.[folder] === undefined);

        if (undecided.length === 0) {
            return;
        }

        const printed = await probe(undecided.flatMap((folder) => [folder, insideWorktreeRoot(folder)])).catch(() => null);

        if (printed === null) {
            return;
        }

        const answers = printed.split('\n').map((line) => line.trim());
        // Read after the probe: another project of the instance may have been decided while it ran.
        const decided: Record<string, string> = { ...this.roots[place] };
        let changed = false;

        undecided.forEach((folder, i) => {
            const answer = answers[i];
            let root: string | null = null;

            if (answer === 'holds' || answer === 'writable') {
                root = freeRoot(insideWorktreeRoot(folder), folder, Object.values(decided));
            } else if (answer === 'refused' && home.startsWith('/')) {
                root = freeRoot(posix.join(posix.resolve(home), 'worktree', posix.basename(folder) || 'root'), folder, Object.values(decided));
            }
            if (root !== null && decided[folder] === undefined) {
                decided[folder] = root;
                changed = true;
            }
        });

        if (changed) {
            this.roots[place] = decided;
            this.store.write(this.roots);
        }
    }
}

/* The root as asked, with the folder's hash after its name when another folder's worktrees already go there. */
function freeRoot(root: string, folder: string, taken: readonly string[]): string {
    if (!taken.includes(root)) {
        return root;
    }

    return `${root}-${createHash('sha1').update(folder).digest('hex').slice(0, 8)}`;
}
