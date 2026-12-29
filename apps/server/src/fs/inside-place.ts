import { posix } from 'node:path';
import { CodedError } from '@adecore/agents';
import { ProjectFsError } from '../disk/fs-error.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { insideWorktreeRootsOf, LocationNotReady, type InsideLocation, type WorktreeRootOf } from '../environments/location.ts';
import { errorText } from '../error-text.ts';
import { stateRefusal } from './write.ts';

/*
 * The files of a project that lives inside an environment, as a file request reaches them: through the instance's
 * file guest, never on the machine. A path there is POSIX on every machine and means nothing here, so nothing below
 * ever touches the machine's disk with one, and nothing a guest answered is taken for a path on the machine.
 */
export interface InsidePlace {
    projectId: string;
    fs: ProjectFs;
    /* The project's folder inside. */
    folder: string;
    /*
     * Where a request may reach: the folder and its worktree root, and for a project in a subfolder of its repository
     * the repository's worktree root too, as the guest's jail has them for this project.
     */
    roots: string[];
    /* The one folder a request keeps to besides, with its links resolved; null for a request that names none. */
    within: string | null;
}

type InsideErrorCode = 'outside-project' | 'project-not-found' | 'environment-not-ready' | 'not-held' | 'bad-path' | 'git-state' | 'ruimte-state';

export class InsideError extends CodedError<InsideErrorCode> {}

export interface InsidePlacesDeps {
    /* Where a project lives when it is inside an instance; null for one on the machine. */
    locationOf(projectId: string): InsideLocation | null;
    /* The instance's file guest; throws `LocationNotReady` while it is not ready. */
    fsAt(location: InsideLocation): ProjectFs;
    /* Where the worktrees of a folder inside go, as the instance decided it; the guest's jail holds the same. */
    worktreeRootOf: WorktreeRootOf;
    /* The project's folder as the registry has it: its path inside for a project there. */
    folderOf(projectId: string): Promise<string | null>;
    holdersOf(projectId: string): readonly string[];
}

export interface InsidePlaces {
    /*
     * The place of a project inside, or null when the request names none or a project on the machine, whose rules stay as
     * they are. A project this machine does not know is refused: its paths may be of an environment it lived in.
     */
    placeOf(projectId: string | undefined): Promise<InsidePlace | null>;
    /*
     * The same, and only for a client that has the project open, as a save on the machine keeps to the projects a client
     * holds. `within` is the folder of the project the request keeps to, past every link.
     */
    heldPlaceOf(clientId: string, projectId: string | undefined, within?: string): Promise<InsidePlace | null>;
    /* Whether a project is one of the machine's own folders; false for one inside and one this machine does not know. */
    onMachine(projectId: string): Promise<boolean>;
}

export function insidePlaces(deps: InsidePlacesDeps): InsidePlaces {
    const placeOf = async (projectId: string | undefined): Promise<InsidePlace | null> => {
        if (projectId === undefined) {
            return null;
        }

        const location = deps.locationOf(projectId);

        if (location === null) {
            if ((await deps.folderOf(projectId)) === null) {
                throw new InsideError('project-not-found', 'That project is not known on this machine');
            }

            return null;
        }

        let fs: ProjectFs;

        try {
            fs = deps.fsAt(location);
        } catch (e) {
            if (e instanceof LocationNotReady) {
                throw new InsideError('environment-not-ready', e.message);
            }
            throw e;
        }

        const folder = await deps.folderOf(projectId);

        if (folder === null) {
            throw new InsideError('project-not-found', 'That project is not known on this machine');
        }

        const resolved = posix.resolve(folder);

        return { projectId, fs, folder: resolved, roots: [resolved, ...(await insideWorktreeRootsOf(fs, resolved, deps.worktreeRootOf))], within: null };
    };

    return {
        placeOf,
        onMachine: async (projectId) => deps.locationOf(projectId) === null && (await deps.folderOf(projectId)) !== null,
        heldPlaceOf: async (clientId, projectId, within) => {
            const place = await placeOf(projectId);

            if (place !== null && !deps.holdersOf(place.projectId).includes(clientId)) {
                throw new InsideError('not-held', 'That project is not open here');
            }

            return place === null || within === undefined ? place : keptWithin(place, within);
        }
    };
}

/* Machine places only: a request that names no project inside. */
export const NO_INSIDE: InsidePlaces = { placeOf: async () => null, heldPlaceOf: async () => null, onMachine: async () => true };

export function withinPosix(root: string, path: string): boolean {
    return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/* An absolute POSIX path, resolved, or a refusal. */
export function insidePath(path: string): string {
    if (path.includes('\0') || !path.startsWith('/')) {
        throw new InsideError('bad-path', 'A path inside an environment is absolute');
    }

    return posix.resolve(path);
}

async function realOrSelf(fs: ProjectFs, path: string): Promise<string> {
    return fs.realpath(path).catch(() => path);
}

/* The roots as the guest spells them, past links, so `..` or a linked folder never decides what is inside. */
export async function realRootsOf(place: InsidePlace): Promise<string[]> {
    return Promise.all(place.roots.map((root) => realOrSelf(place.fs, root)));
}

/*
 * Where a path really lands: an existing entry past every link above it, the entry itself kept when `keepLink`
 * (a link is moved or trashed as the link), and a path that is not there yet under the deepest folder that is.
 */
export async function realInside(fs: ProjectFs, path: string, keepLink: boolean): Promise<{ real: string; exists: boolean }> {
    const entry = await fs.lstat(path).catch((e: unknown) => {
        if (e instanceof ProjectFsError && e.code === 'outside-root') {
            throw new InsideError('outside-project', `${path} is outside the project`);
        }

        return null;
    });

    if (entry !== null) {
        if (keepLink && entry.kind === 'symlink') {
            return { real: posix.join(await realOrSelf(fs, posix.dirname(path)), posix.basename(path)), exists: true };
        }

        return { real: await fs.realpath(path), exists: true };
    }

    const missing: string[] = [];
    let current = path;

    for (;;) {
        const parent = posix.dirname(current);

        missing.unshift(posix.basename(current));
        // The guest answers nothing outside its jail, so a path none of whose folders it shows is outside the project.
        if (parent === current) {
            throw new InsideError('outside-project', `${path} is outside the project`);
        }
        current = parent;

        const found = await fs.realpath(current).catch(() => null);

        if (found !== null) {
            return { real: posix.join(found, ...missing), exists: false };
        }
    }
}

/* The root of the place a real path lies in, or a refusal; `named` is how the refusal names it. */
export function rootIn(roots: readonly string[], real: string, named: string): string {
    const root = roots.find((candidate) => withinPosix(candidate, real));

    if (root === undefined) {
        throw new InsideError('outside-project', `${named} is outside the project`);
    }

    return root;
}

/* The root of a place a real path lies in, or a refusal: outside the project, or outside the folder the request keeps to. */
async function rootOfPlace(place: InsidePlace, real: string, named: string): Promise<string> {
    const root = rootIn(await realRootsOf(place), real, named);

    if (place.within !== null) {
        rootIn([place.within], real, named);
    }

    return root;
}

/* The place for a request that keeps to one folder of the project, itself judged against the project's roots. */
async function keptWithin(place: InsidePlace, within: string): Promise<InsidePlace> {
    const asked = insidePath(within);
    const { real } = await realInside(place.fs, asked, false);

    await rootOfPlace(place, real, asked);

    return { ...place, within: real };
}

/* Refuses a path that lands outside the project's folder and its worktrees; answers where it lands. */
export async function judgeRead(place: InsidePlace, path: string): Promise<string> {
    const asked = insidePath(path);
    const { real } = await realInside(place.fs, asked, false);

    await rootOfPlace(place, real, asked);

    return asked;
}

/*
 * What a change may touch: inside the project's folder and its worktrees, never `.git` or Ruimte's own state, which
 * moves only through `project.save` and its rev. Answers the real path, its root and whether it is there.
 */
export async function judgeChange(place: InsidePlace, path: string, verb: string, keepLink = true): Promise<{ real: string; root: string; exists: boolean }> {
    const asked = insidePath(path);
    const { real, exists } = await realInside(place.fs, asked, keepLink);
    const root = await rootOfPlace(place, real, asked);
    const refused = stateRefusal(posix.relative(root, real).split('/'), asked, verb);

    if (refused !== null) {
        throw new InsideError(refused.code, refused.message);
    }

    return { real, root, exists };
}

/* A failure of the guest in the words of the request, with its code where the port has one. */
export function insideFailure(e: unknown): unknown {
    if (e instanceof CodedError || !(e instanceof ProjectFsError)) {
        return e;
    }

    return new CodedError(e.code === 'outside-root' ? 'outside-project' : e.code, errorText(e));
}
