import { posix } from 'node:path';
import { CodedError } from '@adecore/agents';
import { PROJECT_DIR, shownPath } from '@ruimte/contracts';
import { orAbsent, ProjectFsError } from '../disk/fs-error.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { isInside } from '../disk/paths.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import type { WorkPlaces } from '../environments/work-places.ts';
import { errorText } from '../error-text.ts';
import { stateRefusal } from './write.ts';

/*
 * The files that exist only inside the environment of a project (`disk/inside-path.ts`), as a file request reaches them:
 * through the project's `ProjectFs`, never on the machine, where such a path leads to nothing. The path names its project
 * itself, so no request has to say whose it is.
 */
export interface InsidePlace {
    projectId: string;
    fs: ProjectFs;
    /* The folders a change may land in: where the worktrees of the project go inside. */
    roots: readonly string[];
    /* What a read may land in besides, past a link: the project's own folder, which a client that holds it reads anyway. */
    folder: string;
    /* The one folder a request keeps to besides, with its links resolved; null for a request that names none. */
    within: string | null;
}

type InsideErrorCode = 'outside-project' | 'project-not-found' | 'environment-not-ready' | 'not-held' | 'bad-path' | 'git-state' | 'ruimte-state';

export class InsideError extends CodedError<InsideErrorCode> {}

export interface InsidePlacesDeps {
    work: Pick<WorkPlaces, 'ownerOf' | 'of' | 'now' | 'worktreeRootsOf'>;
    /* The project's folder on the machine. */
    folderOf(projectId: string): string | null;
    projectOfFolder(folder: string): string | null;
    holdersOf(projectId: string): readonly string[];
}

export interface InsidePlaces {
    /* The place of a path that exists only inside, or null for one of the machine, whose rules stay as they are. */
    placeOf(path: string): Promise<InsidePlace | null>;
    /*
     * The same, and only for a client that has the project open, as a save on the machine keeps to the projects a client
     * holds. `within` is the folder the request keeps to, past every link.
     */
    heldPlaceOf(clientId: string, path: string, within?: string): Promise<InsidePlace | null>;
    /*
     * How an absolute path goes by here that a process of the project in `folder` names as it sees it inside; null when the
     * project does not run inside, or is not ready.
     */
    nameOf(folder: string, path: string): string | null;
    /* Where the worktrees of the project in `folder` go that exist only inside. */
    rootsOf(folder: string): readonly string[];
}

export function insidePlaces({ work, folderOf, projectOfFolder, holdersOf }: InsidePlacesDeps): InsidePlaces {
    const rootsOf = (projectId: string): string[] => work.worktreeRootsOf(projectId).map(({ root }) => root);
    const placeOf = async (path: string): Promise<InsidePlace | null> => {
        const only = readInsideOnly(path);

        if (only === null) {
            return null;
        }

        const projectId = work.ownerOf(path);
        const folder = projectId === null ? null : folderOf(projectId);

        if (projectId === null || folder === null) {
            throw new InsideError('project-not-found', `${only.path} exists only inside an environment that no project of this machine runs in now`);
        }

        const lookup = await work.of(projectId);

        if (lookup.kind === 'not-ready') {
            throw new InsideError('environment-not-ready', lookup.reason);
        }

        return { projectId, fs: lookup.fs, roots: rootsOf(projectId), folder, within: null };
    };

    return {
        placeOf,
        heldPlaceOf: async (clientId, path, within) => {
            const place = await placeOf(path);

            if (place !== null && !holdersOf(place.projectId).includes(clientId)) {
                throw new InsideError('not-held', 'That project is not open here');
            }

            return place === null || within === undefined ? place : await keptWithin(place, within);
        },
        nameOf: (folder, path) => {
            const projectId = projectOfFolder(folder);

            if (projectId === null || !posix.isAbsolute(path) || readInsideOnly(path) !== null) {
                return null;
            }

            const lookup = work.now(projectId);

            if (lookup.kind === 'not-ready' || lookup.fs.place.kind === 'machine') {
                return null;
            }

            try {
                return lookup.fs.fromProgram(posix.normalize(path));
            } catch (e) {
                if (e instanceof ProjectFsError) {
                    return null;
                }

                throw e;
            }
        },
        rootsOf: (folder) => {
            const projectId = projectOfFolder(folder);

            return projectId === null ? [] : rootsOf(projectId);
        }
    };
}

/* An absolute path as the place spells one, resolved, or a refusal. */
export function insidePath({ fs }: Pick<InsidePlace, 'fs'>, path: string): string {
    if (path.includes('\0') || !fs.path.isAbsolute(path)) {
        throw new InsideError('bad-path', 'A path inside an environment is absolute');
    }

    return fs.path.resolve(path);
}

async function realOrSelf(fs: ProjectFs, path: string): Promise<string> {
    return await fs.realpath(path).catch(() => path);
}

/* The roots a change may land in, past links, so `..` or a linked folder never decides what is inside. */
export async function realRootsOf(place: InsidePlace): Promise<string[]> {
    return await Promise.all(place.roots.map((root) => realOrSelf(place.fs, root)));
}

/* The same with the project's own folder, for a read. */
export async function readableRootsOf(place: InsidePlace): Promise<string[]> {
    return [...(await realRootsOf(place)), await realOrSelf(place.fs, place.folder)];
}

function outsideProject(path: string): InsideError {
    return new InsideError('outside-project', `${shownPath(path)} is outside the project`);
}

/*
 * Where a path really lands: an existing entry past every link above it, the entry itself kept when `keepLink`
 * (a link is moved or trashed as the link), and a path that is not there yet under the deepest folder that is.
 */
async function realInside(fs: ProjectFs, path: string, keepLink: boolean): Promise<{ real: string; exists: boolean }> {
    const entry = await orAbsent(fs.lstat(path)).catch((e: unknown) => {
        throw e instanceof ProjectFsError && e.code === 'outside-root' ? outsideProject(path) : insideFailure(e);
    });

    if (entry !== null) {
        if (keepLink && entry.kind === 'symlink') {
            return { real: fs.path.join(await realOrSelf(fs, fs.path.dirname(path)), fs.path.basename(path)), exists: true };
        }

        // A link to nothing has no real path, so what is asked of it finds nothing there either.
        const real = await orAbsent(fs.realpath(path)).catch((e: unknown) => {
            throw insideFailure(e);
        });

        return real === null ? { real: path, exists: false } : { real, exists: true };
    }

    const missing: string[] = [];
    let current = path;

    for (;;) {
        const parent = fs.path.dirname(current);

        missing.unshift(fs.path.basename(current));
        // The guest answers nothing outside its jail, so a path none of whose folders it shows is outside the project.
        if (parent === current) {
            throw outsideProject(path);
        }
        current = parent;

        const found = await fs.realpath(current).catch(() => null);

        if (found !== null) {
            return { real: fs.path.join(found, ...missing), exists: false };
        }
    }
}

/* The root a real path lies in, or a refusal; `named` is how the refusal names it. */
export function rootIn({ fs }: Pick<InsidePlace, 'fs'>, roots: readonly string[], real: string, named: string): string {
    const root = roots.find((candidate) => isInside(fs.path, candidate, real));

    if (root === undefined) {
        throw outsideProject(named);
    }

    return root;
}

/* The root a real path lies in, or a refusal: outside the project, or outside the folder the request keeps to. */
function keptRootOf(place: InsidePlace, roots: readonly string[], real: string, named: string): string {
    const root = rootIn(place, roots, real, named);

    if (place.within !== null) {
        rootIn(place, [place.within], real, named);
    }

    return root;
}

/* The place for a request that keeps to one folder of the project, itself judged against the project's roots. */
async function keptWithin(place: InsidePlace, within: string): Promise<InsidePlace> {
    const asked = insidePath(place, within);
    const { real } = await realInside(place.fs, asked, false);

    keptRootOf(place, await readableRootsOf(place), real, asked);

    return { ...place, within: real };
}

/* Refuses a path that lands outside the project's folder and its worktrees; answers the path as asked, resolved. */
export async function judgeRead(place: InsidePlace, path: string): Promise<string> {
    const asked = insidePath(place, path);
    const { real } = await realInside(place.fs, asked, false);

    keptRootOf(place, await readableRootsOf(place), real, asked);

    return asked;
}

/*
 * What a change may touch: inside the project's worktrees there, never `.git` or Ruimte's own state, which moves only
 * through `project.save` and its rev. Answers the real path, its root and whether it is there.
 */
export async function judgeChange(place: InsidePlace, path: string, verb: string, keepLink = true): Promise<{ real: string; root: string; exists: boolean }> {
    const asked = insidePath(place, path);
    const { real, exists } = await realInside(place.fs, asked, keepLink);
    const root = keptRootOf(place, await realRootsOf(place), real, asked);
    const segments = place.fs.path.relative(root, real).split(place.fs.path.sep);
    // A root holds worktrees, each with a folder of Ruimte of its own, so that folder is looked for at any depth.
    const state = segments.slice(Math.max(segments.indexOf(PROJECT_DIR), 0));
    const refused = stateRefusal(segments, shownPath(asked), verb) ?? stateRefusal(state, shownPath(asked), verb);

    if (refused !== null) {
        throw new InsideError(refused.code, refused.message);
    }

    return { real, root, exists };
}

/* A failure of the guest in the words of the request, with its code where the port has one. */
export function insideFailure(e: unknown): unknown {
    return e instanceof ProjectFsError && e.code === 'outside-root' ? new InsideError('outside-project', errorText(e)) : e;
}
