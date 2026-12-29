import { insidePlaces, type InsidePlaces } from '../fs/inside-place.ts';
import type { DaemonBundles } from './bundles.ts';

/* How a request reaches the files that exist only inside the environment of a project this machine knows. */
export function insidePlacesOf({ environments, projects }: Pick<DaemonBundles, 'environments' | 'projects'>): InsidePlaces {
    const { store } = projects;

    return insidePlaces({
        work: environments.environments.work,
        folderOf: (projectId) => store.index.folderOf(projectId),
        holdersOf: (projectId) => store.holdersOf(projectId)
    });
}
