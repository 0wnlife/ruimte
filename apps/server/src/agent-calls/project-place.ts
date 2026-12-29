import { hostFs } from '../disk/host-fs.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { gitExecutorOn, onGit } from '../git/executor.ts';
import type { CheckoutHost } from '../git/worktree-host.ts';
import type { IndexedPlace } from '../projects/project-index.ts';
import type { ProjectHost } from './host.ts';

/*
 * The file system a project lives on: the machine's own, or for a project inside an environment that instance's, which
 * refuses with the reason (`environment-not-ready`) while the instance is not ready. A host that knows no environments
 * has only the machine's.
 */
export function projectFsOf(projects: Pick<ProjectHost, 'fsOf'>, projectId: string): ProjectFs {
    return projects.fsOf?.(projectId) ?? hostFs;
}

/* The projects a call works in, as far as where their files lie and where their git runs go. */
export type PlacedProjects = Pick<ProjectHost, 'fsOf' | 'workFsOf'>;

/*
 * Runs `work` with git where the project's own work runs: on the machine, in the instance it lives in, or in the
 * environment its folder is bound to. So its worktrees are listed, made and claimed there and none of its hooks run
 * elsewhere. Asked at every call, and refused with the reason while an environment is not ready.
 */
export function onProjectGit<T>(projects: PlacedProjects, projectId: string, work: () => T): T {
    return onGit(gitExecutorOn(projects.workFsOf?.(projectId) ?? projectFsOf(projects, projectId)), work);
}

/* Where the projects of a host lie and work, for a host that stands in for it. */
export function placesOf(projects: PlacedProjects): PlacedProjects {
    return {
        ...(projects.fsOf === undefined ? {} : { fsOf: (projectId: string) => projects.fsOf!(projectId) }),
        ...(projects.workFsOf === undefined ? {} : { workFsOf: (projectId: string) => projects.workFsOf!(projectId) })
    };
}

/* The checkouts of a repository of a project, for the checks that hold a path to them. */
export function checkoutPathsOf(
    host: { projects: PlacedProjects; checkouts: Pick<CheckoutHost, 'paths'> },
    projectId: string
): (folder: string) => Promise<string[]> {
    return (folder) => onProjectGit(host.projects, projectId, () => host.checkouts.paths(folder));
}

/*
 * Where a caller's own files lie, a prompt or a result file it names: its project's folder, on the file system that
 * project lives on.
 */
export function callerFilesOf(
    projects: Pick<ProjectHost, 'fsOf'>,
    _callerId: string,
    place: { projectId: string; folder: string }
): { projectId: string; folder: string; fs: ProjectFs } {
    return { projectId: place.projectId, folder: place.folder, fs: projectFsOf(projects, place.projectId) };
}

/* Where the work of what a caller opens lies: its project, folder and canvas, and the file system that project lives on. */
export type WorkPlace = IndexedPlace & { fs: ProjectFs };

export function workPlaceOf(projects: Pick<ProjectHost, 'fsOf'>, place: IndexedPlace): WorkPlace {
    return { ...place, fs: projectFsOf(projects, place.projectId) };
}
