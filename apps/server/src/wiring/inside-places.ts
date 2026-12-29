import { hostFs } from '../disk/host-fs.ts';
import { RunsInsideError } from '../disk/machine-start.ts';
import type { Environments } from '../environments/environments.ts';
import { errorText } from '../error-text.ts';
import { insidePlaces, type InsidePlaces } from '../fs/inside-place.ts';
import { gitExecutorOn, refusedGit, type GitExecutor } from '../git/executor.ts';
import type { GitDeps } from '../handlers/git.ts';
import type { ProjectStore } from '../projects/project-store.ts';

/*
 * Where the file requests of a project that lives inside an environment go: its instance's file guest, with the
 * project's folder as the registry has it. One for the areas and one for the HTTP routes; it holds nothing.
 */
export function wireInsidePlaces(environments: Environments, store: Pick<ProjectStore, 'known' | 'holdersOf'>): InsidePlaces {
    return insidePlaces({
        locationOf: (projectId) => environments.locationOf(projectId),
        fsAt: (location) => environments.files.fsAt(location),
        worktreeRootOf: environments.files.worktreeRootOf,
        folderOf: async (projectId) => (await store.known()).find((project) => project.projectId === projectId)?.folder ?? null,
        holdersOf: (projectId) => store.holdersOf(projectId)
    });
}

/* What a git request may name to say which checkout it is about. */
interface GitRequestPlace {
    projectId?: unknown;
    location?: { environment?: unknown; instance?: unknown };
    cwd?: unknown;
    repo?: unknown;
    folder?: unknown;
    path?: unknown;
    paths?: unknown;
}

/* The folder a git request is about. `path` comes last, since beside another folder it names a file in it. */
function folderAsked({ cwd, repo, folder, path, paths }: GitRequestPlace): string | null {
    const [first] = Array.isArray(paths) ? (paths as unknown[]) : [];

    return [cwd, repo, folder, path, first].find((candidate) => typeof candidate === 'string') ?? null;
}

/*
 * Where a git request runs: where the work of the project it names runs, else in the instance its location names, else
 * where the work in its folder runs. A project on the machine does not decide it alone, since the folder may belong to
 * another project that is bound to an environment. An environment that is not ready says why; nothing runs here instead.
 */
export function gitPlaceOf(environments: Pick<Environments, 'work' | 'files'>): GitDeps['placeOf'] {
    return async (payload) => {
        const asked = (payload ?? {}) as GitRequestPlace;
        const { projectId, location } = asked;

        if (typeof projectId === 'string') {
            const named = await environments.work.of(projectId);

            if (named.kind === 'not-ready' || named.fs.place.kind !== 'machine') {
                return named;
            }
        } else if (typeof location?.environment === 'string' && typeof location.instance === 'string') {
            return environments.files.lookupAt({ environment: location.environment, instance: location.instance });
        }

        const folder = folderAsked(asked);

        return folder === null ? { kind: 'ready', fs: hostFs } : await environments.work.at(folder);
    };
}

/*
 * Git for a project beside its files. A folder of this machine is still read while its environment is not ready, and then only
 * git says why it cannot run; a project that lives inside has no files either, so it throws.
 */
export function projectGitOf(store: Pick<ProjectStore, 'fsOf' | 'locationOf' | 'workFsOf'>, projectId: string): GitExecutor {
    if (store.locationOf(projectId) !== null) {
        return gitExecutorOn(store.fsOf(projectId));
    }

    try {
        return gitExecutorOn(store.workFsOf(projectId));
    } catch (e) {
        return refusedGit(hostFs, new RunsInsideError('runs-inside', errorText(e)));
    }
}
