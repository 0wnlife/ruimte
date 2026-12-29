import type { MainCanvas } from '@ruimte/contracts';
import { nameOfMainCanvas, type NameOfCanvas } from '@/main-canvas/rules';
import { currentEndpointId } from '@/state/current-endpoint';
import { useViewsByProject, viewsByProjectNow, type ViewsByProject } from '@/state/places';
import { useProjectList, type ProjectRow } from '@/state/project-list';
import { nameOf } from '@/views/active-view';

interface NameSources {
    endpointId: string;
    /* Of the projects on this page, whose canvases are the only ones this window knows by name. */
    views: ViewsByProject;
    projects: readonly ProjectRow[];
}

export function namesFrom({ endpointId, views, projects }: NameSources): NameOfCanvas {
    return (canvas) => {
        const project = projects.find((row) => row.endpointId === endpointId && row.summary.projectId === canvas.projectId)?.summary.name;
        const view = views.get(canvas.projectId)?.find((candidate) => candidate.id === canvas.viewId);
        const name = view === undefined ? project : nameOf(view);

        return name === undefined ? null : { project: project ?? name, canvas: name };
    };
}

/* The canvases of the machine on screen by name. */
export function useNameOfCanvas(endpointId: string): NameOfCanvas {
    const views = useViewsByProject();
    const projects = useProjectList((state) => state.projects);

    return namesFrom({ endpointId, views, projects });
}

/* The name outside a render, for a toast or a palette row. */
export function currentNameOf(mainCanvas: Pick<MainCanvas, 'name' | 'members'>): string {
    return nameOfMainCanvas(
        mainCanvas,
        namesFrom({ endpointId: currentEndpointId(), views: viewsByProjectNow(), projects: useProjectList.getState().projects })
    );
}
