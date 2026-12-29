import { makeBundle as makeBundleHere, fetchBundle as fetchBundleHere } from './bundles.ts';
import { fileChange as fileChangeHere } from './diff.ts';
import { onMachine } from './executor.ts';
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
import { counterpartOf as counterpartOfHere, worktreePlaceOf as worktreePlaceOfHere } from './worktree-place.ts';

/*
 * What the rest of the daemon asks of git for paths that are always the machine's own. The functions of the other
 * modules run in the place their caller set and refuse to guess one; importing from here is how a caller says it means
 * the machine.
 */
function machineOnly<Args extends unknown[], Answer>(ask: (...args: Args) => Answer): (...args: Args) => Answer {
    return (...args) => onMachine(() => ask(...args));
}

export const git = machineOnly(gitHere);
export const gitOrThrow = machineOnly(gitOrThrowHere);
export const readGit = machineOnly(readGitHere);
export const runGit = machineOnly(runGitHere);
export const pathInRepo = machineOnly(pathInRepoHere);
export const repositoryRoot = machineOnly(repositoryRootHere);
export const toplevel = machineOnly(toplevelHere);
export const verifyRev = machineOnly(verifyRevHere);
export const cachedRepos = machineOnly(cachedReposHere);
export const readLog = machineOnly(readLogHere);
export const fileChange = machineOnly(fileChangeHere);
export const ignoredPaths = machineOnly(ignoredPathsHere);
export const isTrackedPath = machineOnly(isTrackedPathHere);
export const listIgnoredFiles = machineOnly(listIgnoredFilesHere);
export const makeBundle = machineOnly(makeBundleHere);
export const fetchBundle = machineOnly(fetchBundleHere);
export const worktreePlaceOf = machineOnly(worktreePlaceOfHere);
export const counterpartOf = machineOnly(counterpartOfHere);

/* A git service whose every method runs on the machine, for who holds the service without ever naming a place. */
export function machineService<T extends object>(service: T): T {
    return new Proxy(service, {
        get(target, name) {
            const member: unknown = Reflect.get(target, name, target);

            return typeof member === 'function' ? (...args: unknown[]): unknown => onMachine((): unknown => Reflect.apply(member, target, args)) : member;
        }
    });
}
