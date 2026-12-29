import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import type { PlaceKey } from '../disk/place-key.ts';
import { JsonFileStore } from '../json-file-store.ts';
import type { InsideRunner } from './inside-runner.ts';
import type { InsideExec } from './placement.ts';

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

/* Whether a checkout stands at a path inside; `unknown` when the user processes run as may not look there. */
export type StandingInside = 'stands' | 'gone' | 'unknown';

/*
 * Reads a path a line and prints a `StandingInside` for each. A `.git` that leads nowhere still stands. Without one it is
 * `gone` only when the nearest folder that is there on the way up may be entered, since a closed one hides what is in it.
 */
const STANDING_SCRIPT =
    'while IFS= read -r p; do if [ -e "$p/.git" ] || [ -L "$p/.git" ]; then echo stands; continue; fi; ' +
    'while [ ! -e "$p" ] && [ ! -L "$p" ]; do p=$(dirname -- "$p"); done; ' +
    'if [ -d "$p" ] && [ ! -x "$p" ]; then echo unknown; elif [ -e "$p" ]; then echo gone; else echo unknown; fi; done; exit 0';

/* What stands at each of these paths inside, which git printed a line each. */
export async function standingWorktrees(
    runner: Pick<InsideRunner, 'run'>,
    exec: InsideExec,
    paths: readonly string[]
): Promise<ReadonlyMap<string, StandingInside>> {
    const printed = await runner.run(exec, ['sh', '-c', STANDING_SCRIPT, 'ruimte-standing'], paths.map((path) => `${path}\n`).join(''));
    const answers = printed.split('\n').map((line) => line.trim());

    return new Map(paths.map((path, index) => [path, answers[index] === 'stands' || answers[index] === 'gone' ? answers[index] : 'unknown']));
}

/* Where the worktrees of a folder inside go when nothing speaks against it: beside the folder, never in it. */
export function besideFolder(folder: string): string {
    return `${folder === '/' ? '/root' : folder}.worktrees`;
}

/* The environment of a project the folders are in: the same path in two of them is two folders. */
export interface RootsPlace {
    project: PlaceKey;
    environment: string;
}

function keyOf({ project, environment }: RootsPlace): string {
    return `${project} ${environment}`;
}

// Per project and environment (`keyOf`), each folder's worktree root, as it was decided once.
const RootsSchema = z.record(z.string(), z.record(z.string(), z.string()));
type Roots = z.infer<typeof RootsSchema>;

/*
 * The worktree root of every folder inside, decided once per project and folder and kept under
 * `$RUIMTE_HOME/environment-worktrees.json`, so worktrees made earlier are found again after a restart: beside the folder
 * (`besideFolder`) when the user processes run as may make it there or it already holds something, else under that user's
 * home inside, since a folder such as `/workspaces` is often the system's. A folder not decided yet goes beside it.
 */
export class InsideWorktreeRoots {
    private readonly store: JsonFileStore<Roots>;
    private readonly roots: Roots;

    // Absent keeps the decisions in memory, as a test does.
    constructor(path?: string) {
        this.store = new JsonFileStore(path, RootsSchema, 'worktree roots inside are decided again');
        this.roots = this.store.read() ?? {};
    }

    rootOf(place: RootsPlace, path: string): string {
        const folder = posix.resolve(path);

        return this.roots[keyOf(place)]?.[folder] ?? besideFolder(folder);
    }

    /*
     * Decides the root of each folder not decided yet, through `probe` (`WORKTREE_PROBE_SCRIPT` with its arguments, run as
     * the user processes run as). A probe that fails, a folder that is not there and an answer not understood decide
     * nothing, so the next time asks again. `home` is that user's home inside.
     */
    async decide(place: RootsPlace, paths: readonly string[], home: string, probe: (args: string[]) => Promise<string>): Promise<void> {
        const key = keyOf(place);
        const undecided = [...new Set(paths.map((path) => posix.resolve(path)))].filter((folder) => this.roots[key]?.[folder] === undefined);

        if (undecided.length === 0) {
            return;
        }

        const printed = await probe(undecided.flatMap((folder) => [folder, besideFolder(folder)])).catch(() => null);

        if (printed === null) {
            return;
        }

        const answers = printed.split('\n').map((line) => line.trim());
        // Read after the probe: another folder of the project may have been decided while it ran.
        const decided: Record<string, string> = { ...this.roots[key] };
        let changed = false;

        undecided.forEach((folder, i) => {
            const answer = answers[i];
            let root: string | null = null;

            if (answer === 'holds' || answer === 'writable') {
                root = freeRoot(besideFolder(folder), folder, Object.values(decided));
            } else if (answer === 'refused' && home.startsWith('/')) {
                root = freeRoot(besideFolder(posix.join(posix.resolve(home), posix.basename(folder) || 'root')), folder, Object.values(decided));
            }
            if (root !== null && decided[folder] === undefined) {
                decided[folder] = root;
                changed = true;
            }
        });

        if (changed) {
            this.roots[key] = decided;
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
