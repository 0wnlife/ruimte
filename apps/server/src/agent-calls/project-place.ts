import { ToolRefusal } from '@adecore/agents/context';
import { hostFs, type ProjectFs } from '../disk/project-fs.ts';
import { gitExecutorOn, onGit } from '../git/run.ts';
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
    return fs.key === 'machine' ? work() : onGit(gitExecutorOn(fs), work);
}

/*
 * Where a caller's own files lie, a prompt or a result file it names: the project a person placed it in, else the
 * project of its canvas, on the file system that project lives on.
 */
export function callerFilesOf(
    projects: Pick<ProjectHost, 'fsOf' | 'placementOf'>,
    callerId: string,
    place: { projectId: string; folder: string }
): { projectId: string; folder: string; fs: ProjectFs } {
    const placement = projects.placementOf?.(callerId) ?? null;
    if (placement === null) {
        return { projectId: place.projectId, folder: place.folder, fs: projectFsOf(projects, place.projectId) };
    }
    if (placement.folder === null) {
        throw new ToolRefusal(
            'placed-project-gone',
            `You run in project ${placement.projectId}, which this machine no longer knows, so no file of yours is read`
        );
    }
    return { projectId: placement.projectId, folder: placement.folder, fs: projectFsOf(projects, placement.projectId) };
}

/* Where the work of what a caller opens lies: its project, folder and canvas, and the file system that project lives on. */
export type WorkPlace = IndexedPlace & { fs: ProjectFs };

/*
 * Where what the caller opens works: the other project of this machine a person placed the caller in, else
 * the project of its canvas. A node a placed caller opens inherits the placement, so its folder, cwd, worktrees and
 * environment are that project's while it stands on the caller's canvas with its line.
 */
export function workPlaceOf(projects: Pick<ProjectHost, 'fsOf' | 'placementOf'>, callerId: string, place: IndexedPlace, inherits: boolean): WorkPlace {
    const placement = inherits ? (projects.placementOf?.(callerId) ?? null) : null;
    if (placement === null) {
        return { ...place, fs: projectFsOf(projects, place.projectId) };
    }
    if (placement.folder === null) {
        throw new ToolRefusal('placed-project-gone', `You run in project ${placement.projectId}, which this machine no longer knows, so nothing opens there`);
    }
    return { ...place, projectId: placement.projectId, folder: placement.folder, fs: projectFsOf(projects, placement.projectId) };
}
