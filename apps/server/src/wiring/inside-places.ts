import type { Environments } from '../environments/environments.ts';
import { insidePlaces, type InsidePlaces } from '../fs/inside-place.ts';
import type { ProjectStore } from '../projects/project-store.ts';

/*
 * Where the file requests of a project that lives inside an environment go: its instance's file guest, with the
 * project's folder as the registry has it. One for the areas and one for the HTTP routes; it holds nothing.
 */
export function wireInsidePlaces(environments: Environments, store: Pick<ProjectStore, 'known' | 'holdersOf'>): InsidePlaces {
    return insidePlaces({
        locationOf: (projectId) => environments.locationOf(projectId),
        fsAt: (location) => environments.fsAt(location),
        worktreeRootOf: environments.worktreeRootOf,
        folderOf: async (projectId) => (await store.known()).find((project) => project.projectId === projectId)?.folder ?? null,
        holdersOf: (projectId) => store.holdersOf(projectId)
    });
}
