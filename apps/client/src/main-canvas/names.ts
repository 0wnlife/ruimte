import type { MainCanvas, ProjectView } from '@ruimte/contracts';
import { nameOfMainCanvas, type NameOfCanvas } from '@/main-canvas/rules';
import { currentEndpointId } from '@/state/current-endpoint';
import { useDocument } from '@/state/document';
import { useProject } from '@/state/project';
import { useProjectList, type ProjectRow } from '@/state/project-list';
import { nameOf } from '@/views/active-view';

interface NameSources {
    endpointId: string;
    /* The open project, whose canvases are the only ones this window knows by name. */
    projectId: string | null;
    views: readonly ProjectView[];
    projects: readonly ProjectRow[];
}

export function namesFrom({ endpointId, projectId, views, projects }: NameSources): NameOfCanvas {
    return (canvas) => {
        const project = projects.find((row) => row.endpointId === endpointId && row.summary.projectId === canvas.projectId)?.summary.name;
        const view = canvas.projectId === projectId ? views.find((candidate) => candidate.id === canvas.viewId) : undefined;
        const name = view === undefined ? project : nameOf(view);

        return name === undefined ? null : { project: project ?? name, canvas: name };
    };
}

export function useNameOfCanvas(endpointId: string): NameOfCanvas {
    const projectId = useProject((state) => (state.currentEndpointId === endpointId ? (state.current?.projectId ?? null) : null));
    const views = useDocument((state) => state.views);
    const projects = useProjectList((state) => state.projects);

    return namesFrom({ endpointId, projectId, views, projects });
}

/* The name outside a render, for a toast or a palette row. */
export function currentNameOf(mainCanvas: Pick<MainCanvas, 'name' | 'members'>): string {
    return nameOfMainCanvas(
        mainCanvas,
        namesFrom({
            endpointId: currentEndpointId(),
            projectId: useProject.getState().current?.projectId ?? null,
            views: useDocument.getState().views,
            projects: useProjectList.getState().projects
        })
    );
}
