import { makeBundle as makeBundleHere, fetchBundle as fetchBundleHere } from './bundles.ts';
import { fileChange as fileChangeHere } from './diff.ts';
import { onMachine } from './executor.ts';
import { inFolder } from './folder-place.ts';
import { ignoredPaths as ignoredPathsHere, isTrackedPath as isTrackedPathHere } from './ignore.ts';
import { listIgnoredFiles as listIgnoredFilesHere } from './ignored.ts';
import { readLog as readLogHere } from './log.ts';
import { cachedRepos as cachedReposHere } from './repo-cache.ts';
import {
    git as gitHere,
    gitOrThrow as gitOrThrowHere,
    pathInRepo as pathInRepoHere,
    readGit as readGitHere,
    repositoryRoot as repositoryRootHere,
    runGit as runGitHere,
    toplevel as toplevelHere,
    verifyRev as verifyRevHere
} from './run.ts';
import { counterpartOf as counterpartOfHere, worktreePlaceOf as worktreePlaceOfHere, type PlaceCheckouts, type WorktreePlace } from './worktree-place.ts';

/*
 * What the rest of the daemon asks of git for paths that are always the machine's own. The functions of the other
 * modules run in the place their caller set and refuse to guess one; importing from here is how a caller says it means
 * a folder of the machine. Git then runs where what is done in that folder runs (`folder-place.ts`): here, or inside the
 * environment that can write it, which keeps every path as this machine has it.
 */
function byFolder<Rest extends unknown[], Answer>(ask: (folder: string, ...rest: Rest) => Promise<Answer>): (folder: string, ...rest: Rest) => Promise<Answer> {
    return (folder, ...rest) => inFolder(folder, () => ask(folder, ...rest));
}

/* The same for a question with its arguments or paths first and its folder after them. */
function askedIn<Asked, Rest extends unknown[], Answer>(
    ask: (asked: Asked, folder: string, ...rest: Rest) => Promise<Answer>
): (asked: Asked, folder: string, ...rest: Rest) => Promise<Answer> {
    return (asked, folder, ...rest) => inFolder(folder, () => ask(asked, folder, ...rest));
}

/* For work with another machine, which is refused for a project whose git runs inside. */
function machineOnly<Args extends unknown[], Answer>(ask: (...args: Args) => Answer): (...args: Args) => Answer {
    return (...args) => onMachine(() => ask(...args));
}

export const git = askedIn(gitHere);
export const gitOrThrow = askedIn(gitOrThrowHere);
export const readGit = askedIn(readGitHere);
export const runGit = askedIn(runGitHere);
export const pathInRepo = byFolder(pathInRepoHere);
export const repositoryRoot = byFolder(repositoryRootHere);
export const toplevel = byFolder(toplevelHere);
export const verifyRev = askedIn(verifyRevHere);
export const cachedRepos = byFolder(cachedReposHere);
export const readLog = byFolder(readLogHere);
export const fileChange = byFolder(fileChangeHere);
export const ignoredPaths = askedIn(ignoredPathsHere);
export const isTrackedPath = byFolder(isTrackedPathHere);
export const listIgnoredFiles = byFolder(listIgnoredFilesHere);
export const makeBundle = machineOnly(makeBundleHere);
export const fetchBundle = machineOnly(fetchBundleHere);

export function worktreePlaceOf(checkouts: PlaceCheckouts, folder: string, cwd: string): Promise<WorktreePlace | null> {
    return inFolder(cwd, () => worktreePlaceOfHere(checkouts, folder, cwd));
}

export function counterpartOf(place: WorktreePlace, path: string): Promise<string | null> {
    return inFolder(place.path, () => counterpartOfHere(place, path));
}

/* A git service whose every method runs on the machine, for who holds the service without ever naming a place. */
export function machineService<T extends object>(service: T): T {
    return new Proxy(service, {
        get(target, name) {
            const member: unknown = Reflect.get(target, name, target);

            return typeof member === 'function' ? (...args: unknown[]): unknown => onMachine((): unknown => Reflect.apply(member, target, args)) : member;
        }
    });
}
