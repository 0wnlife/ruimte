import { isAbsolute, join, posix, resolve } from 'node:path';
import { CodedError } from '@adecore/agents';
import { isWithin } from '@adecore/utils/path';
import { PROJECT_DIR, shownPath } from '@ruimte/contracts';
import { isUnanswered, orAbsent, orUnseen, ProjectFsError } from '../disk/fs-error.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { isMachineStatePath, MachineHomeError, type MachineHome } from '../disk/machine-home.ts';
import { isInside } from '../disk/paths.ts';
import { toPosix } from '../disk/posix-path.ts';
import type { FsLookup, ProjectFs } from '../disk/project-fs.ts';
import { realOrSelf as realOnMachine } from '../disk/real-path.ts';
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
    /*
     * The worktrees of the project that lie on this machine and that its environment shows, a change may land in as well.
     * Asked only for a path in none of the roots, since git has to list them.
     */
    shownWorktrees(): Promise<readonly string[]>;
    /* What a read may land in besides, past a link: the project's own folder, which a client that holds it reads anyway. */
    folder: string;
    /* The one folder a request keeps to besides, with its links resolved; null for a request that names none. */
    within: string | null;
    /* What the machine keeps for itself, which a folder it shows inside may hold (`landIn`). */
    home: Pick<MachineHome, 'refuse' | 'refuseHolding' | 'policy'>;
}

type InsideErrorCode = 'outside-project' | 'project-not-found' | 'environment-not-ready' | 'not-held' | 'bad-path' | 'git-state' | 'ruimte-state';

export class InsideError extends CodedError<InsideErrorCode> {}

export interface InsidePlacesDeps {
    work: Pick<WorkPlaces, 'ownerOf' | 'of' | 'now' | 'worktreeFoldersOf'>;
    /* The project's folder on the machine. */
    folderOf(projectId: string): string | null;
    projectOfFolder(folder: string): string | null;
    holdersOf(projectId: string): readonly string[];
    /* The worktrees git lists for the project in its folder that Ruimte made for it, wherever they are. */
    worktreesOf(projectId: string, folder: string): Promise<readonly string[]>;
    home: InsidePlace['home'];
}

/*
 * What a path stands for that a process of a project names. Inside its environment an absolute path is one of there, and
 * so is a relative one that leaves the folder it starts from, so the machine's file of the same name is another one, and
 * while nobody can say what it is there, neither can it stand in.
 */
export type NamedPath =
    /*
     * As written: a relative path that stays in the project or the folder it starts from, one that says itself that it exists
     * only inside, or one of a project that runs on the machine.
     */
    | { kind: 'here' }
    /* How the path inside goes by here; null for one this machine cannot spell. */
    | { kind: 'inside'; path: string | null }
    | { kind: 'not-ready'; reason: string };

export interface InsidePlaces {
    /*
     * The path a request goes by from here on. A folder of the machine that its environment shows has one name here, the
     * machine's, so a path that names it as one inside becomes that and meets every rule of the machine. Any other path
     * stays as it is, also while its environment cannot be asked: `placeOf` then says why.
     */
    ownPathOf(path: string): Promise<string>;
    /* The place of a path that exists only inside, or null for one of the machine, whose rules stay as they are. */
    placeOf(path: string): Promise<InsidePlace | null>;
    /*
     * The same, and only for a client that has the project open, as a save on the machine keeps to the projects a client
     * holds. `within` is the folder the request keeps to, past every link.
     */
    heldPlaceOf(clientId: string, path: string, within?: string): Promise<InsidePlace | null>;
    /*
     * The whole of a project whose work runs inside, for a change a program of there names, such as the edit of a language
     * server: its own folder besides its worktrees, all reached inside. A link made there then leads no further than its
     * maker reaches, also one that changes after it was judged. Null for a project that runs on the machine.
     */
    wholePlaceOf(projectId: string): Promise<InsidePlace | null>;
    /* The same for a client, held as above. */
    projectPlaceOf(clientId: string, projectId: string, within?: string): Promise<InsidePlace | null>;
    /* What a path stands for that a process of the project in `folder` names, a relative one from `cwd`, the project's folder without it. */
    nameOf(folder: string, path: string, cwd?: string): NamedPath;
    /* Whether the project in `folder` runs inside an environment, also while that is not ready. */
    runsInside(folder: string): boolean;
    /* Where the worktrees of the project in `folder` go that exist only inside. */
    rootsOf(folder: string): readonly string[];
}

/*
 * Where a request lands that carries out an edit of a project's servers. A server inside an environment chose the path, so
 * the machine never opens it by its name here: whatever runs inside could put a link there after it was judged. A request
 * without `editOf` is a person's own and goes by its path.
 */
export async function placeFor(
    places: Pick<InsidePlaces, 'heldPlaceOf' | 'projectPlaceOf'>,
    clientId: string,
    editOf: string | undefined,
    path: string,
    within?: string
): Promise<InsidePlace | null> {
    const place = editOf === undefined ? null : await places.projectPlaceOf(clientId, editOf, within);

    return place ?? (await places.heldPlaceOf(clientId, path, within));
}

export function insidePlaces({ work, folderOf, projectOfFolder, holdersOf, worktreesOf, home }: InsidePlacesDeps): InsidePlaces {
    const rootsOf = (projectId: string): readonly string[] => work.worktreeFoldersOf(projectId);
    const heldBy = async (clientId: string, place: InsidePlace, within?: string): Promise<InsidePlace> => {
        if (!holdersOf(place.projectId).includes(clientId)) {
            throw new InsideError('not-held', 'That project is not open here');
        }

        return within === undefined ? place : await keptWithin(place, within);
    };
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

        return { projectId, fs: lookup.fs, roots: rootsOf(projectId), shownWorktrees: async () => [], folder, within: null, home };
    };
    const wholePlaceOf = async (projectId: string): Promise<InsidePlace | null> => {
        const lookup = await work.of(projectId);

        if (lookup.kind === 'not-ready') {
            throw new InsideError('environment-not-ready', lookup.reason);
        }

        const { fs } = lookup;

        if (fs.place.kind === 'machine') {
            return null;
        }

        const folder = folderOf(projectId);

        if (folder === null) {
            throw new InsideError('project-not-found', 'This machine does not know that project');
        }

        let listed: Promise<readonly string[]> | undefined;

        return {
            projectId,
            fs,
            roots: [folder, ...rootsOf(projectId)],
            shownWorktrees: () => (listed ??= worktreesOf(projectId, folder).then((worktrees) => shownOf(fs, worktrees))),
            folder,
            within: null,
            home
        };
    };

    /* What the project in a folder of the machine runs in now, or null for one that runs on the machine. */
    const insideOf = (folder: string): FsLookup | null => {
        const projectId = projectOfFolder(folder);
        const lookup = projectId === null ? null : work.now(projectId);

        return lookup?.kind === 'ready' && lookup.fs.place.kind === 'machine' ? null : lookup;
    };

    return {
        ownPathOf: async (path) => {
            const projectId = readInsideOnly(path) === null ? null : work.ownerOf(path);
            const lookup = projectId === null ? null : await work.of(projectId);

            return lookup?.kind === 'ready' ? (ownSpelling(lookup.fs, path) ?? path) : path;
        },
        placeOf,
        heldPlaceOf: async (clientId, path, within) => {
            const place = await placeOf(path);

            return place === null ? null : await heldBy(clientId, place, within);
        },
        wholePlaceOf,
        projectPlaceOf: async (clientId, projectId, within) => {
            const place = await wholePlaceOf(projectId);

            return place === null ? null : await heldBy(clientId, place, within);
        },
        nameOf: (folder, path, cwd = folder) => {
            const lookup = insideOf(folder);

            if (lookup === null || (posix.isAbsolute(path) ? readInsideOnly(path) !== null : staysIn([folder, cwd], path, cwd))) {
                return { kind: 'here' };
            }
            if (lookup.kind === 'not-ready') {
                return lookup;
            }

            const named = posix.isAbsolute(path) ? posix.normalize(path) : programPath(lookup.fs, cwd, path);

            return { kind: 'inside', path: named === null ? null : namedHere(lookup.fs, named) };
        },
        runsInside: (folder) => insideOf(folder) !== null,
        rootsOf: (folder) => {
            const projectId = projectOfFolder(folder);

            return projectId === null ? [] : rootsOf(projectId);
        }
    };
}

/*
 * Which of these worktrees of the machine an environment shows, by their own paths and never by where those lead: whatever
 * runs inside can put a link in the place of a worktree, and would then choose what counts as the project. A change is
 * judged by its real path, so one through such a link lies in none of them.
 */
function shownOf(fs: ProjectFs, worktrees: readonly string[]): string[] {
    return worktrees.flatMap((worktree) => (readInsideOnly(worktree) === null ? (shownAs(fs, worktree) ?? []) : []));
}

/* The name a folder of the machine goes by through its environment; null for one that is not shown there. */
function shownAs(fs: ProjectFs, path: string): string | null {
    try {
        return fs.fromProgram(fs.toProgram(path));
    } catch (e) {
        if (e instanceof ProjectFsError && e.code === 'outside-root') {
            return null;
        }

        throw e;
    }
}

/* Whether a path written from `cwd` needs no environment to say what it is: it stays in one of these folders, or is no path of a program inside. */
function staysIn(folders: readonly string[], path: string, cwd: string): boolean {
    return isAbsolute(path) || folders.some((folder) => isWithin(folder, resolve(cwd, path)));
}

/* A relative path as a program that stands in `cwd` means it inside; null when nothing inside shows that folder. */
function programPath(fs: ProjectFs, cwd: string, path: string): string | null {
    try {
        return posix.resolve(fs.toProgram(cwd), toPosix(path));
    } catch (e) {
        if (e instanceof ProjectFsError) {
            return null;
        }

        throw e;
    }
}

/* How a path its programs name goes by here; null for one with a name this machine cannot spell. */
function namedHere(fs: ProjectFs, path: string): string | null {
    try {
        return fs.fromProgram(path);
    } catch (e) {
        if (e instanceof ProjectFsError) {
            return null;
        }

        throw e;
    }
}

/* The one spelling of a path on its place, past a mount it was named through; null for one the place does not have. */
function ownSpelling(fs: ProjectFs, path: string): string | null {
    const only = readInsideOnly(path);

    return only === null ? path : namedHere(fs, only.path);
}

/* An absolute path as the place spells one, resolved, or a refusal. */
export function insidePath({ fs }: Pick<InsidePlace, 'fs'>, path: string): string {
    if (path.includes('\0') || !fs.path.isAbsolute(path)) {
        throw new InsideError('bad-path', 'A path inside an environment is absolute');
    }

    return fs.path.resolve(path);
}

async function realOrSelf(fs: ProjectFs, path: string): Promise<string> {
    const real = await orUnseen(fs.realpath(path)).catch((e: unknown) => {
        throw insideFailure(e);
    });

    return real ?? path;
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

        const found = await orUnseen(fs.realpath(current)).catch((e: unknown) => {
            throw insideFailure(e);
        });

        if (found !== null) {
            return { real: fs.path.join(found, ...missing), exists: false };
        }
    }
}

/* The root a real path lies in, or a refusal; `named` is how the refusal names it. */
function rootIn({ fs }: Pick<InsidePlace, 'fs'>, roots: readonly string[], real: string, named: string): string {
    const root = roots.find((candidate) => isInside(fs.path, candidate, real));

    if (root === undefined) {
        throw outsideProject(named);
    }

    return root;
}

/*
 * The one judge of where a path of a request lands: the root its real path lies in, or a refusal because it is outside the
 * project, outside the folder the request keeps to, or the machine's own state. A real path is the machine's wherever a
 * folder of the machine is shown inside, however it was asked for, so what lies there is held to the machine's own rule.
 */
async function landIn(place: InsidePlace, roots: readonly string[], real: string, named: string): Promise<string> {
    const isIn = (root: string): boolean => isInside(place.fs.path, root, real);
    const root = rootIn(place, roots.some(isIn) ? roots : await place.shownWorktrees(), real, named);

    if (place.within !== null) {
        rootIn(place, [place.within], real, named);
    }
    if (readInsideOnly(real) === null) {
        await place.home.refuse(real);
    }

    return root;
}

/* Whether what stands at a path may be read; for a name that came from a program inside, which can make it anything. */
export async function mayRead(place: InsidePlace, roots: readonly string[], path: string): Promise<boolean> {
    const real = await orUnseen(place.fs.realpath(path));

    if (real === null) {
        return false;
    }

    try {
        await landIn(place, roots, real, path);

        return true;
    } catch (e) {
        if (e instanceof InsideError || e instanceof MachineHomeError) {
            return false;
        }

        throw e;
    }
}

/*
 * Refuses a change of everything under a path that takes the home of the machine along, or any folder of the machine shown
 * deeper in one that exists only inside: a removal would go through it, and a move would leave it at a path that hides whose
 * it is.
 */
async function refuseTakingMachine({ fs, home }: InsidePlace, real: string): Promise<void> {
    if (readInsideOnly(real) === null) {
        await home.refuseHolding(real);

        return;
    }

    const [shown] = fs.machineFoldersIn(real);

    if (shown !== undefined) {
        throw new InsideError('outside-project', `${shownPath(real)} holds a folder of this machine at ${shown.at}, so it is not changed from here`);
    }
}

/*
 * Which of the names below a judged folder a list, a search or a watch tells of: every one, but for the machine's own state in
 * a folder of the machine, which its own lists leave out as well. `real` is the real path of that folder.
 */
export async function namesOpenBelow(place: InsidePlace, real: string): Promise<(relative: string) => boolean> {
    const shown = readInsideOnly(real) === null ? [{ at: '', folder: real }] : place.fs.machineFoldersIn(real);

    if (shown.length === 0) {
        return () => true;
    }

    const policy = await place.home.policy();
    const folders = await Promise.all(shown.map(async ({ at, folder }) => ({ at, folder: await realOnMachine(folder) })));

    // One may be shown inside another, and hides what that one has there.
    folders.sort((left, right) => right.at.length - left.at.length);

    return (relative) => {
        const name = toPosix(relative);
        const nearest = folders.find(({ at }) => at === '' || name === at || name.startsWith(`${at}/`));

        return nearest === undefined || !isMachineStatePath(policy, join(nearest.folder, name.slice(nearest.at.length)));
    };
}

/* The place for a request that keeps to one folder of the project, itself judged against the project's roots. */
async function keptWithin(place: InsidePlace, within: string): Promise<InsidePlace> {
    const asked = insidePath(place, within);
    const { real } = await realInside(place.fs, asked, false);

    await landIn(place, await readableRootsOf(place), real, asked);

    return { ...place, within: real };
}

/* The path as asked, resolved, and where it really is, for one that may be read. */
export interface JudgedRead {
    asked: string;
    real: string;
}

/* Refuses a path that lands outside the project's folder and its worktrees. */
export async function judgeFolder(place: InsidePlace, path: string): Promise<JudgedRead> {
    const asked = insidePath(place, path);
    const { real } = await realInside(place.fs, asked, false);

    await landIn(place, await readableRootsOf(place), real, asked);

    return { asked, real };
}

/* `judgeFolder` for a request that needs only the path as asked. */
export async function judgeRead(place: InsidePlace, path: string): Promise<string> {
    return (await judgeFolder(place, path)).asked;
}

/*
 * What a change may touch: inside the project's worktrees there, never `.git` or Ruimte's own state, which moves only
 * through `project.save` and its rev. Answers the real path, its root and whether it is there.
 */
export async function judgeChange(
    place: InsidePlace,
    path: string,
    verb: string,
    keepLink = true,
    known?: readonly string[]
): Promise<{ real: string; root: string; exists: boolean }> {
    const asked = insidePath(place, path);
    const { real, exists } = await realInside(place.fs, asked, keepLink);
    const root = await landIn(place, known ?? (await realRootsOf(place)), real, asked);

    await refuseTakingMachine(place, real);

    const segments = place.fs.path.relative(root, real).split(place.fs.path.sep);
    // A root holds worktrees, each with a folder of Ruimte of its own, so that folder is looked for at any depth.
    const state = segments.slice(Math.max(segments.indexOf(PROJECT_DIR), 0));
    const refused = stateRefusal(segments, shownPath(asked), verb) ?? stateRefusal(state, shownPath(asked), verb);

    if (refused !== null) {
        throw new InsideError(refused.code, refused.message);
    }

    return { real, root, exists };
}

/* Why none of a list of changes may be made, by where each path really lands; null when all may. Rejects when the environment does not answer. */
export async function changeRefusal(place: InsidePlace, paths: readonly string[]): Promise<string | null> {
    try {
        const roots = await realRootsOf(place);

        for (const path of paths) {
            await judgeChange(place, path, 'changed', true, roots);
        }

        return null;
    } catch (e) {
        if (isUnanswered(e)) {
            throw e;
        }

        return errorText(e);
    }
}

/* A failure of the guest in the words of the request, with its code where the port has one. */
export function insideFailure(e: unknown): unknown {
    return e instanceof ProjectFsError && e.code === 'outside-root' ? new InsideError('outside-project', errorText(e)) : e;
}
