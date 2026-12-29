import { hostFs } from '../disk/host-fs.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { gitExecutorOn, onGit } from '../git/executor.ts';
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

/*
 * Runs `work` with git on a project's file system, so the worktrees of a project inside are listed, made and claimed
 * there, under its worktree root inside, never on the machine at the same path.
 */
export function onProjectFs<T>(fs: ProjectFs, work: () => T): T {
    return onGit(gitExecutorOn(fs), work);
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
