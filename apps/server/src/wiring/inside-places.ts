import type { Environments } from '../environments/environments.ts';
import { insidePlaces, type InsidePlaces } from '../fs/inside-place.ts';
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

/*
 * Where a git request runs: inside the environment of a project that lives there, named by the request's project or
 * location, else on the machine. An environment that is not ready says why; nothing runs here instead.
 */
export function gitPlaceOf(environments: Environments): GitDeps['placeOf'] {
    return async (payload) => {
        const { projectId, location } = (payload ?? {}) as { projectId?: unknown; location?: { environment?: unknown; instance?: unknown } };

        if (typeof projectId === 'string') {
            return environments.files.lookupAt(environments.locationOf(projectId));
        }

        return environments.files.lookupAt(
            typeof location?.environment === 'string' && typeof location.instance === 'string'
                ? { environment: location.environment, instance: location.instance }
                : null
        );
    };
}
