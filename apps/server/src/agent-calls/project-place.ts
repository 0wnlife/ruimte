import { ToolRefusal } from '@adecore/agents/context';
import type { IndexedPlace } from '../projects/project-index.ts';
import type { ProjectHost } from './host.ts';

/*
 * Where a caller's own files lie, a prompt or a result file it names: the project a person placed it in, else the
 * project of its canvas.
 */
export function callerFilesOf(
    projects: Pick<ProjectHost, 'placementOf'>,
    callerId: string,
    place: { projectId: string; folder: string }
): { projectId: string; folder: string } {
    const placement = projects.placementOf?.(callerId) ?? null;
    if (placement === null) {
        return { projectId: place.projectId, folder: place.folder };
    }
    if (placement.folder === null) {
        throw new ToolRefusal(
            'placed-project-gone',
            `You run in project ${placement.projectId}, which this machine no longer knows, so no file of yours is read`
        );
    }
    return { projectId: placement.projectId, folder: placement.folder };
}

/*
 * Where what the caller opens works: the other project of this machine a person placed the caller in, else
 * the project of its canvas. A node a placed caller opens inherits the placement, so its folder, cwd and worktrees
 * are that project's while it stands on the caller's canvas with its line.
 */
export function workPlaceOf(projects: Pick<ProjectHost, 'placementOf'>, callerId: string, place: IndexedPlace, inherits: boolean): IndexedPlace {
    const placement = inherits ? (projects.placementOf?.(callerId) ?? null) : null;
    if (placement === null) {
        return place;
    }
    if (placement.folder === null) {
        throw new ToolRefusal('placed-project-gone', `You run in project ${placement.projectId}, which this machine no longer knows, so nothing opens there`);
    }
    return { ...place, projectId: placement.projectId, folder: placement.folder };
}
