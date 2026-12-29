import { basename, dirname, isAbsolute, join } from 'node:path';
import { isHidden, orAbsent, orUnseen } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import { mapLimited } from '../map-limited.ts';
import { currentGit, gitNative, gitPaths, gitReaches } from './executor.ts';
import type { Listed } from './refs.ts';
import { readRepoText } from './repo-files.ts';
import { git, GitError } from './run.ts';
import type { WorktreeRecord } from './worktree-register.ts';

/*
 * Where the worktrees of a repository stand. Git calls one whose folder it does not find `prunable`, which is no word about
 * whether it exists: the same repository is worked in from the machine and from every environment its project was bound to,
 * and each finds only the folders it has. What stands elsewhere is hidden, never missing, since removing it here would take
 * git's administration of a worktree that still holds work.
 */

/*
 * What is known of one that is hidden: that it stands on the machine or in another environment, that nobody may look where it
 * is, or nothing, since the environment git runs in did not answer or was not asked.
 */
type Hidden = 'machine' | 'environment' | 'closed' | 'unanswered';

export type Standing = { kind: 'there' } | { kind: 'missing' } | { kind: 'hidden'; known: Hidden; where: string };

/* An entry of git under the one path its worktree goes by here, which is the register's where it has the worktree. */
export interface LocatedWorktree extends Listed {
    standing: Standing;
    /* The path the register has it under, which another project of the same environment may have named; null for none. */
    key: string | null;
}

/* Which environment, other than the one the project `here` runs in, still has a worktree of a repository at a path inside. */
export type RememberedElsewhere = (repository: string, inside: string, here: PlaceKey | null) => Promise<FoundElsewhere | null>;

interface FoundElsewhere {
    path: string;
    title: string;
    /* Whether this very path is remembered there. Else it may be among the ones that were too many to remember. */
    isRemembered: boolean;
}

export interface Repository {
    main: string;
    records: ReadonlyMap<string, WorktreeRecord>;
    remembered: RememberedElsewhere;
    /* Whether two paths that exist only inside are of one environment, whichever project each is named after. */
    sharesEnvironment(left: string, right: string): boolean;
}

// Matching them with the register looks at each for each record, so their number is limited before that as well.
const MAX_MATCHED = 1000;
// Names at the end of a path that are tried on this machine; each costs two looks at the disk.
const MAX_NAMES = 24;
// A process inside writes what git lists, so how many of them this machine is searched for is decided here.
const MAX_SOUGHT = 100;
const MAX_AT_ONCE = 8;
// What a `.git` file of a worktree holds is one path.
export const MAX_POINTER = 16 * 1024;

const THERE: Standing = { kind: 'there' };
const MISSING: Standing = { kind: 'missing' };
// Never missing, or a limit would have git forget a worktree that is there.
const NOT_SOUGHT: Standing = { kind: 'hidden', known: 'closed', where: 'in a place Ruimte did not look, since git lists too many worktrees it does not find' };

/* Whether something stands at a path, or `hidden` when that cannot be seen from where git runs. */
export async function standingOf(path: string): Promise<Standing['kind']> {
    try {
        return (await orAbsent(currentGit().fs.stat(path))) === null ? 'missing' : 'there';
    } catch (error) {
        if (isHidden(error)) {
            return 'hidden';
        }

        throw error;
    }
}

/* Every worktree git lists with where it stands. Only one git does not find costs more than a look at its folder. */
export async function locateWorktrees(repository: Repository, entries: readonly Listed[]): Promise<LocatedWorktree[]> {
    const seen = await mapLimited(entries, MAX_AT_ONCE, async (entry) => (entry.prunable ? 'missing' : await standingOf(entry.path)));
    const there = new Set(entries.filter((_, index) => seen[index] === 'there'));
    // Those that stand here first, then those the register has by this very path: the rest may be made up.
    const rank = (entry: Listed): number => (there.has(entry) ? 0 : repository.records.has(entry.path) ? 1 : 2);
    const matched = [...entries].sort((left, right) => rank(left) - rank(right)).slice(0, MAX_MATCHED);
    const recorded = recordedPaths(repository, matched, (entry) => there.has(entry));
    const absent = matched.filter((entry) => !there.has(entry));
    const sought = new Set([...absent.filter((entry) => recorded.has(entry)), ...absent.filter((entry) => !recorded.has(entry))].slice(0, MAX_SOUGHT));

    return await mapLimited(
        entries.map((entry, index) => ({ entry, kind: seen[index] ?? 'missing' })),
        MAX_AT_ONCE,
        async ({ entry, kind }): Promise<LocatedWorktree> => {
            const key = recorded.get(entry) ?? null;

            if (kind === 'there') {
                return { ...entry, standing: THERE, key };
            }

            return sought.has(entry)
                ? { ...(await locate(repository, entry, kind, key)), key }
                : { ...entry, path: key ?? entry.path, standing: NOT_SOUGHT, key };
        }
    );
}

/* Where a worktree of the register stands that git does not list from here. */
export async function standingOfRecord({ main, remembered }: Repository, path: string): Promise<Standing> {
    const elsewhere = await remembered(main, pathInside(path), hereOf());

    if (elsewhere !== null) {
        return { kind: 'hidden', known: elsewhere.isRemembered ? 'environment' : 'closed', where: `inside ${elsewhere.title}` };
    }

    return !gitReaches(path) && readInsideOnly(path) === null && (await pointerOf(path)) !== null ? onMachine(path) : MISSING;
}

/* The refusal of anything asked of a worktree that is hidden. */
export function elsewhere(label: string, where: string): GitError {
    return new GitError('worktree-elsewhere', `The worktree of ${label} is ${where}, which git does not reach from here. Work with it or remove it there.`);
}

function onMachine(path: string): Standing {
    return { kind: 'hidden', known: 'machine', where: `on this machine at ${path}` };
}

async function locate(
    { main, remembered }: Repository,
    entry: Listed,
    seen: 'missing' | 'hidden',
    recorded: string | null
): Promise<Omit<LocatedWorktree, 'key'>> {
    const inside = pathInside(entry.path);

    // The register is the word of this machine, and any other path has to be the very worktree git means.
    if (recorded !== null && recorded !== entry.path && readInsideOnly(recorded) === null && (await pointerOf(recorded)) !== null) {
        return { ...entry, path: recorded, standing: onMachine(recorded) };
    }
    const { paths, isWhole } = machinePaths(main, inside);

    for (const path of paths) {
        if (await isWorktreeOf(main, path, entry)) {
            return { ...entry, path, standing: onMachine(path) };
        }
    }

    for (const path of new Set([inside, ...(recorded === null ? [] : [pathInside(recorded)])])) {
        const found = await remembered(main, path, hereOf());

        if (found !== null) {
            // By the path of the register it may be another worktree, one of the same name or branch from before.
            const isElsewhere = found.isRemembered && path === inside;

            return {
                ...entry,
                path: recorded ?? found.path,
                standing: { kind: 'hidden', known: entry.unanswered ? 'unanswered' : isElsewhere ? 'environment' : 'closed', where: `inside ${found.title}` }
            };
        }
    }

    return {
        ...entry,
        path: recorded ?? entry.path,
        standing:
            seen === 'missing'
                ? isWhole
                    ? MISSING
                    : NOT_SOUGHT
                : { kind: 'hidden', known: entry.unanswered ? 'unanswered' : 'closed', where: 'in a folder that is not shared with the environment' }
    };
}

/* The project whose environment git runs in; null on the machine. */
function hereOf(): PlaceKey | null {
    const { place } = currentGit().fs;

    return place.kind === 'machine' ? null : place.id;
}

/* A path as git wrote it down, whichever project's environment it goes by here. */
function pathInside(path: string): string {
    return readInsideOnly(path)?.path ?? path;
}

/* How a record that git lists by another path is known, the surest first. Each is of one worktree. */
const SAME: readonly ((entry: Listed, path: string, record: WorktreeRecord) => boolean)[] = [
    (entry, path) => path === entry.path,
    // The same path in an environment.
    (entry, path) => pathInside(path) === pathInside(entry.path),
    // The same folder in one that shows it elsewhere, which keeps its name.
    (entry, path) => lastName(path) === lastName(pathInside(entry.path)),
    // A branch is checked out in one worktree only.
    (entry, _path, record) => record.branch === entry.branch
];

/*
 * The path the register has each worktree under, for those it has. One that stands here is only ever its own record, by the
 * name another project of its environment gives the folder at most; one git does not find may be known by less.
 */
function recordedPaths({ records, sharesEnvironment }: Repository, entries: readonly Listed[], isThere: (entry: Listed) => boolean): Map<Listed, string> {
    const free = new Map(records);
    const found = new Map<Listed, string>();

    for (const isSame of SAME) {
        for (const entry of entries.filter((candidate) => !found.has(candidate))) {
            const isKnown = (path: string): boolean =>
                path === entry.path || !isThere(entry) || (isSameInside(path, entry.path) && sharesEnvironment(path, entry.path));
            const path = [...free].find(([candidate, record]) => isKnown(candidate) && isSame(entry, candidate, record))?.[0];

            if (path !== undefined) {
                found.set(entry, path);
                free.delete(path);
            }
        }
    }

    return found;
}

function isSameInside(left: string, right: string): boolean {
    const [one, other] = [readInsideOnly(left), readInsideOnly(right)];

    return one !== null && other !== null && one.path === other.path;
}

function lastName(path: string): string {
    return path.split(/[\\/]/).findLast((name) => name !== '') ?? '';
}

/*
 * Where on this machine a worktree may stand that git wrote down by a path of elsewhere: at that path, or as far below or
 * beside the main checkout as it is there, where an environment shows the folder under another name. Not `isWhole` when the
 * path has more names than are tried.
 */
function machinePaths(main: string, inside: string): { paths: string[]; isWhole: boolean } {
    const own = isAbsolute(inside) ? [inside] : [];

    if (readInsideOnly(main) !== null) {
        return { paths: own, isWhole: true };
    }

    const all = inside.split(/[\\/]/).filter(Boolean);
    const names = all.slice(-MAX_NAMES);
    const below = names.flatMap((_, index) => [join(main, ...names.slice(index)), join(dirname(main), ...names.slice(index))]);

    return { paths: [...new Set([...own, ...below])], isWhole: names.length === all.length };
}

/* What the `.git` file of a worktree on this machine names as its git folder; null when none stands there. */
async function pointerOf(path: string): Promise<string | null> {
    const fs = gitReaches(path) ? currentGit().fs : hostFs;
    const file = fs.path.join(path, '.git');
    const found = await orUnseen(fs.lstat(file));

    if (found === null || found.kind !== 'file' || found.size > MAX_POINTER) {
        return null;
    }

    const text = new TextDecoder().decode((await orUnseen(fs.read(file, { length: MAX_POINTER }))) ?? undefined);

    return /^gitdir: (.+)$/m.exec(text)?.[1]?.trim() ?? null;
}

/* Whether the worktree at a path of this machine is the one git lists: its git folder in the repository leads back to the path git wrote down. */
async function isWorktreeOf(main: string, path: string, entry: Listed): Promise<boolean> {
    const pointer = await pointerOf(path);

    if (pointer === null) {
        return false;
    }

    const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], main))?.trim();

    if (common === undefined || common === '') {
        return false;
    }

    const back = await readRepoText(gitPaths().join(gitNative(common), 'worktrees', basename(pointer), 'gitdir'), MAX_POINTER);

    return back?.trim() === `${entry.printed}/.git`;
}
