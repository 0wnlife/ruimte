import { isWithin } from '@adecore/utils/path';
import { isAbsent, orAbsent, ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import type { FsStat } from '../disk/project-fs.ts';
import { realOfNearest, realOrNull } from '../disk/real-path.ts';
import { InsideError, judgeRead, type InsidePlace, type InsidePlaces, type NamedPath } from './inside-place.ts';

/*
 * The folders that exist only inside an environment, for whoever is handed a path and no project: the checks on what an
 * agent names, and the folder a chat works in. The daemon of this process answers (`provideInsidePlaces`); without one no
 * such path leads anywhere.
 */
const known = new Set<InsidePlaces>();

/* Has every such lookup of this process ask `places` too, until the answer is called. */
export function provideInsidePlaces(places: InsidePlaces): () => void {
    known.add(places);

    return () => {
        known.delete(places);
    };
}

/* The place of a path that exists only inside, or null for one of the machine. Throws why such a path cannot be reached now. */
export async function insidePlaceAt(path: string): Promise<InsidePlace | null> {
    const only = readInsideOnly(path);

    if (only === null) {
        return null;
    }

    let failure = new InsideError('project-not-found', `${only.path} exists only inside an environment that no project of this machine runs in now`);

    for (const places of known) {
        try {
            return await places.placeOf(path);
        } catch (e) {
            // Whoever knows the project says why it cannot be reached; that another does not know it is no reason.
            if (!(e instanceof InsideError) || e.code !== 'project-not-found') {
                throw e;
            }
            failure = e;
        }
    }

    throw failure;
}

/* Whether the project in `folder` runs inside an environment, whose temp folder and other files are not this machine's. */
export function runsInside(folder: string): boolean {
    return [...known].some((places) => places.runsInside(folder));
}

/* What a path stands for that an agent of the project in `folder` names, a relative one from `cwd`, the project's folder without it. */
export function namedInside(folder: string, path: string, cwd = folder): NamedPath {
    for (const places of known) {
        const named = places.nameOf(folder, path, cwd);

        if (named.kind !== 'here') {
            return named;
        }
    }

    return { kind: 'here' };
}

/*
 * Whether a path names something in one of these folders of the machine, as written or past the links above it. Of a
 * project that runs inside only such a path is the machine's own; any other is what its environment has there.
 */
export async function liesIn(folders: readonly string[], path: string): Promise<boolean> {
    if (folders.some((folder) => isWithin(folder, path))) {
        return true;
    }

    const [real, ...reals] = await Promise.all([path, ...folders].map(realOfNearest));

    return reals.some((folder) => isWithin(folder, real!));
}

/* The paths among these that lie in one of the folders (`liesIn`). */
export async function onlyIn(folders: readonly string[], paths: readonly string[]): Promise<string[]> {
    const found = await Promise.all(paths.map(async (path) => ((await liesIn(folders, path)) ? [path] : [])));

    return found.flat();
}

/* Where the worktrees of the project in `folder` go that exist only inside; none while nothing of it runs there. */
export function insideRootsOf(folder: string): string[] {
    return [...known].flatMap((places) => places.rootsOf(folder));
}

/* What stands at an absolute path and where it really is, wherever that is; null when nothing does. */
export interface Found {
    real: string;
    stat: FsStat;
}

export async function findAt(path: string): Promise<Found | null> {
    const place = await insidePlaceAt(path);

    if (place === null) {
        const real = await realOrNull(path);

        return real === null ? null : { real, stat: await hostFs.stat(real) };
    }

    const asked = await judgeRead(place, path);
    const real = await orAbsent(place.fs.realpath(asked));

    return real === null ? null : { real, stat: await place.fs.stat(real) };
}

/* The real path of what stands at an absolute one, wherever that is; throws when nothing does. */
export async function realAt(path: string): Promise<string> {
    const found = await findAt(path);

    if (found === null) {
        throw new ProjectFsError('not-found', `${path} is not there`);
    }

    return found.real;
}

/* Whether nothing stands at a path. A path inside that cannot be reached now is not gone. */
export async function isGone(path: string): Promise<boolean> {
    try {
        const place = await insidePlaceAt(path);

        if (place === null) {
            return (await realOrNull(path)) === null;
        }

        await place.fs.stat(path);

        return false;
    } catch (e) {
        return isAbsent(e);
    }
}

/*
 * Refuses what no request may be handed by its path: the machine's own state, or for a path that exists only inside what
 * lies outside its project there.
 */
export async function refuseClosed(machineHome: Pick<MachineHome, 'refuse'>, path: string): Promise<void> {
    const place = await insidePlaceAt(path);

    if (place === null) {
        await machineHome.refuse(path);
    } else {
        await judgeRead(place, path);
    }
}
