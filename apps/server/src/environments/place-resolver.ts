import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { EnvironmentBindings } from './bindings.ts';
import { insidePath, isWithin } from './boot.ts';
import type { PlaceLookup, Placement } from './placement.ts';

/* What is known of the environments at the moment of a lookup. */
export interface KnownPlaces {
    prepared(projectId: string): Placement | undefined;
    /* Why a bound project is not ready, for the reason a refused start gives. */
    failure(projectId: string): string | undefined;
    title(environment: string): string;
}

/* Decides where a process runs: on the machine, inside a ready environment, or nowhere. */
export class PlaceResolver {
    private readonly bindings: EnvironmentBindings;
    private readonly folderOf: (projectId: string) => string | null;
    private readonly known: KnownPlaces;

    constructor(bindings: EnvironmentBindings, folderOf: (projectId: string) => string | null, known: KnownPlaces) {
        this.bindings = bindings;
        this.folderOf = folderOf;
        this.known = known;
    }

    /* Where a folder runs, from what is known now; what a chat's start, which cannot wait, goes by. */
    placeNow(cwd: string): PlaceLookup {
        const bound = this.boundProjectOf(cwd);

        if (bound === null) {
            return { kind: 'machine' };
        }

        const { projectId, environment } = bound;
        const prepared = this.known.prepared(projectId);
        const title = this.known.title(environment);

        if (prepared === undefined) {
            const failure = this.known.failure(projectId);

            return {
                kind: 'blocked',
                reason:
                    failure === undefined
                        ? `This project runs in ${title}, which is not ready. Start it from the Run menu.`
                        : `${title} is not ready: ${failure}`
            };
        }

        const inside = insidePath(resolve(cwd), prepared.mounts);

        if (inside === null) {
            return {
                kind: 'blocked',
                reason: `${cwd} is not shared with ${title}. A worktree of this project runs there only when ${title} mounts the worktree folder too.`
            };
        }

        return { kind: 'inside', placement: prepared, cwd: inside };
    }

    /*
     * The bound project a folder belongs to: the one whose folder holds it, or, for a git worktree, the one whose folder
     * and the worktree's main checkout hold each other. The most specific folder wins, so two projects in one repository
     * each keep their own worktrees.
     */
    boundProjectOf(cwd: string): { projectId: string; environment: string } | null {
        const bound = this.bindings.projects();

        if (bound.length === 0) {
            return null;
        }

        const path = resolve(cwd);
        // Read at every start, never cached: a worktree made since the last look must not run on the machine.
        const worktree = worktreeOf(path);
        let best: { projectId: string; environment: string; folder: string } | null = null;

        for (const projectId of bound) {
            const environment = this.bindings.of(projectId);
            const folder = this.folderOf(projectId);

            if (environment !== null && folder !== null && holdsFolder(folder, path, worktree) && (best === null || folder.length > best.folder.length)) {
                best = { projectId, environment, folder };
            }
        }

        return best === null ? null : { projectId: best.projectId, environment: best.environment };
    }
}

/*
 * Whether a project folder holds a path: directly, or as the same place in a git worktree of the checkout the folder is
 * in, so a worktree of a repository's root project is the root's and one of its `web` subfolder project is that one's.
 * A folder above the repository holds all of its worktrees.
 */
function holdsFolder(folder: string, path: string, worktree: { root: string; main: string } | null): boolean {
    if (isWithin(folder, path)) {
        return true;
    }
    if (worktree === null) {
        return false;
    }
    if (isWithin(worktree.main, folder)) {
        return isWithin(join(worktree.root, relative(worktree.main, folder)), path);
    }

    return isWithin(folder, worktree.main);
}

/* The git worktree a folder sits in, its root and main checkout read from its `.git` file; null for any other folder. */
function worktreeOf(path: string): { root: string; main: string } | null {
    try {
        for (let folder = path; ; folder = dirname(folder)) {
            const dotGit = join(folder, '.git');

            if (existsSync(dotGit)) {
                if (statSync(dotGit).isDirectory()) {
                    return null;
                }

                const main = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(readFileSync(dotGit, 'utf8'))?.[1];

                // Git writes a relative gitdir with `worktree.useRelativePaths`, relative to the worktree's own folder.
                return main === undefined ? null : { root: folder, main: resolve(folder, main) };
            }
            if (dirname(folder) === folder) {
                return null;
            }
        }
    } catch {
        // A folder that cannot be read is in no worktree Ruimte can tell; its own folder still decides.
        return null;
    }
}
