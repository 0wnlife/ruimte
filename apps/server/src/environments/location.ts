import { posix } from 'node:path';
import { storedPlace } from '../disk/fs-place.ts';
import { isBelow } from '../disk/paths.ts';
import { instanceKey, type PlaceKey } from '../disk/place-key.ts';
import type { ProjectFs } from '../disk/project-fs.ts';

/*
 * Where a project lives: a folder on the machine, or a folder inside an instance of an environment that exists only
 * there, never mounted. The location is the machine's own and lives in the registry (`$RUIMTE_HOME/projects.json`),
 * never in `project.json`. Every lookup keys on the project id and the location, never on a path alone: `/workspaces/x`
 * inside can equal a path on the machine.
 */
export type ProjectLocation = { kind: 'machine'; folder: string } | { kind: 'environment'; environment: string; instance: string; path: string };

/* An instance of an environment (`<extension>/<id>` and the provider's own instance id). */
export interface InsideLocation {
    environment: string;
    instance: string;
}

/* The key every per-instance state is kept under: the prepared placement, the relay and the file guest. */
export function locationKey(location: InsideLocation): PlaceKey {
    return instanceKey(location.environment, location.instance);
}

/* An instance that is not ready, so nothing reaches inside it: the reason is the person's to read. */
export class LocationNotReady extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'LocationNotReady';
    }
}

/*
 * The file systems projects live on. `fsAt(null)` is the machine's own disk; an instance's is its file guest, which
 * only a ready instance has: `fsAt` throws `LocationNotReady` with the reason otherwise, and never starts anything.
 */
export interface ProjectFsSource {
    fsAt(location: InsideLocation | null): ProjectFs;
    /* Lets an instance's file guest reach a project path and its worktree root, before a project there opens. */
    admit(location: InsideLocation, path: string): Promise<void>;
    /* Whether `fsAt` answers now, without touching inside. */
    readyAt(location: InsideLocation): boolean;
    /*
     * Makes an instance that runs ready in the background, when nothing made it ready yet; never starts one. Its readiness
     * is told through `onReadyChange`.
     */
    prepareAt(location: InsideLocation): void;
    /* Called with the key of a place whose readiness changed, such as an instance's. */
    onReadyChange(listener: (key: PlaceKey) => void): () => void;
    /* Where the worktrees of a folder inside go, keyed by `locationKey` (`InsideWorktreeRoots`). */
    worktreeRootOf: WorktreeRootOf;
}

/* Where the worktrees of a project inside live by default: beside its folder, never on the machine. */
export function insideWorktreeRoot(path: string): string {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    const name = path.slice(path.lastIndexOf('/') + 1);

    return `${parent === '/' ? '' : parent}/worktree/${name}`;
}

/*
 * Where the worktrees of a folder inside an instance go, as decided once for that instance (`InsideWorktreeRoots` in
 * `worktree-roots.ts`): `place` is the instance's key (`locationKey`). Every user of the root asks this.
 */
export type WorktreeRootOf = (place: PlaceKey, path: string) => string;

/* The key of the instance a file system lies in; a caller only asks it of a project inside. */
function instanceOf(fs: ProjectFs): PlaceKey {
    const key = storedPlace(fs.place);

    if (key === null) {
        throw new Error('A project on the machine has no worktree root inside an environment.');
    }

    return key;
}

/* The folders a file guest may touch for a project inside: its own and the root of its worktrees. */
export function rootsOf(path: string, worktreeRoot: string = insideWorktreeRoot(posix.resolve(path))): string[] {
    return [posix.resolve(path), worktreeRoot];
}

// Short: asked once per project as its instance gets ready or the project opens there.
const TOPLEVEL_TIMEOUT_MS = 10_000;

/*
 * The repository a project inside lives in and its worktree root, when the project is a subfolder of it: git makes the
 * worktrees of a repository beside the repository (`insideWorktreeFolder`), never beside a subfolder, and runs its
 * worktree commands in the main checkout. Asked with git through the guest, which already reaches the project's path.
 * Empty for a project at the root of its repository, one in no repository, or a top git names that does not hold the
 * project, so the jail only ever widens to the repository of one of the location's projects and its worktree root. What
 * a tool or a client may reach stays the project's own folders (`fs/inside-place.ts`, `agent-calls/project-paths.ts`).
 */
export async function repositoryRootsOf(fs: ProjectFs, path: string, rootOf: WorktreeRootOf): Promise<string[]> {
    const repository = await repositoryOf(fs, path);

    return repository === null ? [] : [repository, rootOf(instanceOf(fs), repository)];
}

// One answer per file system and folder: a file request asks for its roots every time, and a git run each time would cost
// an exec. A new guest is a new file system, so a guest started again asks again.
const askedRoots = new WeakMap<ProjectFs, Map<string, Promise<string | null>>>();

/*
 * Where an agent's cwd or a file request of a project inside may reach for worktrees: its own worktree root and, for a
 * project in a subfolder of its repository, the repository's, where git makes them. Never the repository itself.
 */
export async function insideWorktreeRootsOf(fs: ProjectFs, path: string, rootOf: WorktreeRootOf): Promise<string[]> {
    const folder = posix.resolve(path);
    let known = askedRoots.get(fs);

    if (known === undefined) {
        known = new Map();
        askedRoots.set(fs, known);
    }

    let asked = known.get(folder);

    if (asked === undefined) {
        const map = known;

        asked = repositoryAsked(fs, folder).then((repository) => {
            // A guest that could not answer is asked again next time, rather than holding the project to its own root for good.
            if (repository === undefined) {
                map.delete(folder);
            }

            return repository ?? null;
        });
        known.set(folder, asked);
    }

    const repository = await asked;

    const key = instanceOf(fs);

    return [...new Set([rootOf(key, folder), ...(repository === null ? [] : [rootOf(key, repository)])])];
}

/* The repository a project in a subfolder of one is in; null when there is none to add or git could not be asked. */
export async function repositoryOf(fs: ProjectFs, path: string): Promise<string | null> {
    return (await repositoryAsked(fs, path)) ?? null;
}

/* The same, with undefined when git could not be asked. */
async function repositoryAsked(fs: ProjectFs, path: string): Promise<string | null | undefined> {
    const folder = posix.resolve(path);
    const result = await Promise.resolve()
        .then(() => fs.spawn(['git', 'rev-parse', '--show-toplevel'], { cwd: folder, timeoutMs: TOPLEVEL_TIMEOUT_MS }))
        .catch(() => null);

    if (result === null) {
        return undefined;
    }
    if (result.code !== 0) {
        return null;
    }

    const top = new TextDecoder().decode(result.stdout).trim();

    if (!top.startsWith('/')) {
        return null;
    }

    const resolved = posix.resolve(top);

    return isBelow(posix, resolved, folder) ? resolved : null;
}
